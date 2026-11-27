package com.ancilla.companion.core.voice

data class ChunkOptions(
    val firstMinChars: Int = 10,
    val firstMaxChars: Int = 42,
    val minChars: Int = 28,
    val maxChars: Int = 150,
)

class SpeechChunker(
    private val lang: () -> String = { "en" },
    private val options: ChunkOptions = ChunkOptions(),
) {
    private var rawPending = ""
    private var buffer = ""
    private var emitted = 0
    private var inFence = false
    private var inThink = false
    private var visualSeen = false

    val hasVisual: Boolean get() = visualSeen

    fun push(delta: String): List<String> {
        rawPending += delta
        buffer += filterHiddenAndFences(final = false)
        return drain(final = false)
    }

    fun flush(): List<String> {
        buffer += filterHiddenAndFences(final = true)
        return drain(final = true)
    }

    private fun filterHiddenAndFences(final: Boolean): String {
        val out = StringBuilder()
        while (true) {
            if (inThink) {
                val closeIdx = rawPending.indexOf("</think>", ignoreCase = true)
                if (closeIdx >= 0) {
                    rawPending = rawPending.substring(closeIdx + 8)
                    inThink = false
                    continue
                }
                if (final) {
                    rawPending = ""
                    inThink = false
                } else {
                    val keep = trailingPrefixLen(rawPending.lowercase(), "</think>")
                    rawPending = if (keep > 0) rawPending.takeLast(keep) else ""
                }
                break
            }

            val thinkIdx = rawPending.indexOf("<think>", ignoreCase = true)
            val fenceIdx = rawPending.indexOf("```")

            if (thinkIdx >= 0 && (fenceIdx < 0 || thinkIdx < fenceIdx)) {
                val before = rawPending.substring(0, thinkIdx)
                if (!inFence) out.append(before) else if (before.isNotBlank()) visualSeen = true
                rawPending = rawPending.substring(thinkIdx + 7)
                inThink = true
                continue
            }

            if (fenceIdx >= 0) {
                val before = rawPending.substring(0, fenceIdx)
                if (inFence) {
                    if (before.isNotBlank()) visualSeen = true
                } else {
                    out.append(before)
                }
                rawPending = rawPending.substring(fenceIdx + 3)
                inFence = !inFence
                continue
            }

            val keep = if (final) {
                0
            } else {
                maxOf(
                    trailingPrefixLen(rawPending.lowercase(), "<think>"),
                    if (rawPending.endsWith("``")) 2 else if (rawPending.endsWith("`")) 1 else 0,
                )
            }
            val body = rawPending.substring(0, rawPending.length - keep)
            if (inFence) {
                if (body.isNotBlank()) visualSeen = true
            } else {
                out.append(body)
            }
            rawPending = rawPending.substring(rawPending.length - keep)
            break
        }
        if (final && inFence) {
            inFence = false
            visualSeen = true
        }
        return out.toString()
    }

    private fun trailingPrefixLen(text: String, tag: String): Int {
        for (len in (tag.length - 1) downTo 1) {
            if (text.endsWith(tag.substring(0, len))) return len
        }
        return 0
    }

    private fun drain(final: Boolean): List<String> {
        val out = ArrayList<String>()
        while (true) {
            val piece = cutHead(buffer, final) ?: break
            buffer = buffer.substring(piece.second)
            if (piece.first.isNotEmpty()) out.add(piece.first)
            if (buffer.isBlank()) {
                buffer = ""
                break
            }
        }
        if (final) buffer = ""
        return out
    }

    private fun cutHead(text: String, final: Boolean): Pair<String, Int>? {
        if (text.isBlank()) return if (final && text.isNotEmpty()) ("" to text.length) else null
        val first = emitted == 0
        val minChars = if (first) options.firstMinChars else options.minChars
        val maxChars = if (first) options.firstMaxChars else options.maxChars
        val l = lang()
        var end = sentenceEnd(text)
        if (end > 0) {
            while (!first && VoiceText.toSpeakable(text.substring(0, end), l).text.length < minChars) {
                val next = sentenceEnd(text.substring(end))
                if (next < 0) break
                end += next
            }
            return take(text, end)
        }
        if (text.length >= maxChars) {
            val at = softCut(text, minChars, maxChars)
            return take(text, if (at > 0) at else maxChars)
        }
        if (first && text.length >= options.firstMinChars) {
            val at = softCut(text, options.firstMinChars, text.length, anyWord = false)
            if (at in 1 until text.length) return take(text, at)
        }
        if (final) return take(text, text.length)
        return null
    }

    private fun take(text: String, end: Int): Pair<String, Int> {
        val speakable = VoiceText.toSpeakable(text.substring(0, end), lang())
        if (speakable.visual) visualSeen = true
        if (speakable.text.isNotEmpty()) emitted++
        return speakable.text to end
    }

    companion object {
        private val ABBREVIATIONS = setOf(
            "dr", "mr", "mrs", "ms", "prof", "sr", "sra", "srs", "dra", "st", "vs", "etc", "approx",
            "inc", "ltd", "jr", "gen", "col", "lt", "sgt", "fig", "al", "av", "ex", "pág", "pag", "cia", "no",
        )
        private val BEFORE_DOT_RE = Regex("""([\p{L}\p{N}]+)$""")
        private val CLAUSE_RE = Regex("""[,;:]\s""")
        private val DASH_RE = Regex("""\s[—-]\s""")
        private val CONJ_RE = Regex("""\s(?:and|but|or|so|because|which|that|e|mas|ou|porque|que|y|pero|o)\s""", RegexOption.IGNORE_CASE)

        fun stripThinkTags(text: String): String =
            text.replace(Regex("""<think>[\s\S]*?(?:</think>|$)""", RegexOption.IGNORE_CASE), "").trim()

        internal fun sentenceEnd(text: String): Int {
            for (i in text.indices) {
                val ch = text[i]
                if (ch == '\n') return i + 1
                if (ch != '.' && ch != '!' && ch != '?' && ch != '\u2026') continue
                var end = i + 1
                while (end < text.length && text[end] in ".!?\u2026\"')]") {
                    end++
                }
                if (end >= text.length) return -1
                if (!text[end].isWhitespace()) continue
                if (ch == '.') {
                    val before = BEFORE_DOT_RE.find(text.substring(0, i))?.groupValues?.get(1)?.lowercase().orEmpty()
                    if (before in ABBREVIATIONS || (before.length == 1 && before[0].isLetter())) continue
                }
                return end
            }
            return -1
        }

        internal fun softCut(text: String, minLen: Int, limit: Int, anyWord: Boolean = true): Int {
            val window = text.take(limit)
            for (re in listOf(CLAUSE_RE, DASH_RE, CONJ_RE)) {
                var best = -1
                for (m in re.findAll(window)) {
                    val cut = if (re === CONJ_RE) m.range.first + 1 else m.range.last + 1
                    if (cut >= minLen) best = maxOf(best, cut)
                }
                if (best >= 0) return best
            }
            if (!anyWord) return -1
            val space = window.lastIndexOf(' ')
            return if (space >= minLen) space + 1 else -1
        }
    }
}
