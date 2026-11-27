package com.ancilla.companion.core.voice

import kotlin.math.max

data class SpokenSegment(
    val text: String,
    val samples: Long,
    val start: Long,
)

data class HeardEstimate(
    val text: String,
    val complete: Boolean,
    val segments: Int,
)

class SpokenLedger {
    private val parts = ArrayList<SpokenSegment>()
    private var total: Long = 0L

    @Synchronized
    fun add(text: String, samples: Long) {
        if (text.isBlank() || samples <= 0L) return
        parts.add(SpokenSegment(text = text, samples = samples, start = total))
        total += samples
    }

    @Synchronized
    fun beginPending(text: String, estimatedSamples: Long): Int {
        if (text.isBlank() || estimatedSamples <= 0L) return -1
        val index = parts.size
        parts.add(SpokenSegment(text = text, samples = estimatedSamples, start = total))
        total += estimatedSamples
        return index
    }

    @Synchronized
    fun finalizePending(index: Int, actualSamples: Long) {
        if (index !in parts.indices) return
        if (actualSamples <= 0L) {
            parts.removeAt(index)
            recomputeLocked()
            return
        }
        val seg = parts[index]
        parts[index] = seg.copy(samples = actualSamples)
        recomputeLocked()
    }

    private fun recomputeLocked() {
        var cursor = 0L
        for (i in parts.indices) {
            val s = parts[i]
            if (s.start != cursor) {
                parts[i] = s.copy(start = cursor)
            }
            cursor += s.samples
        }
        total = cursor
    }

    @Synchronized
    fun clear() {
        parts.clear()
        total = 0L
    }

    val samples: Long
        @Synchronized get() = total

    val segments: List<SpokenSegment>
        @Synchronized get() = parts.toList()

    val text: String
        @Synchronized get() = parts.joinToString(" ") { it.text }

    @Synchronized
    fun heard(playedSamples: Long): HeardEstimate {
        val played = max(0L, playedSamples)
        if (parts.isEmpty()) return HeardEstimate(text = "", complete = true, segments = 0)
        if (played >= total) return HeardEstimate(text = text, complete = true, segments = parts.size)

        val done = ArrayList<String>()
        for (part in parts) {
            if (played >= part.start + part.samples) {
                done.add(part.text)
                continue
            }
            if (played > part.start) {
                val fraction = (played - part.start).toDouble() / part.samples.toDouble()
                val within = wordsHeard(part.text, fraction)
                if (within.isNotEmpty()) done.add(within)
            }
            break
        }
        val whole = parts.count { played >= it.start + it.samples }
        return HeardEstimate(text = done.joinToString(" "), complete = false, segments = whole)
    }

    companion object {
        private val PAUSE_WEIGHT = mapOf(
            ',' to 3,
            ';' to 4,
            ':' to 4,
            '.' to 6,
            '!' to 6,
            '?' to 6,
            '\u2026' to 6,
        )
        private val NON_ALNUM = Regex("""[^\p{L}\p{N}]""")

        fun wordsHeard(sentence: String, fraction: Double): String {
            val f = fraction.coerceIn(0.0, 1.0)
            if (f >= 1.0) return sentence.trim()
            val tokens = sentence.trim().split(Regex("""\s+""")).filter { it.isNotEmpty() }
            if (tokens.isEmpty()) return ""
            val weights = tokens.map { token ->
                val letters = NON_ALNUM.replace(token, "").length
                val last = token.lastOrNull()
                max(1, letters) + (PAUSE_WEIGHT[last] ?: 0)
            }
            val sum = weights.sum().toDouble()
            var acc = 0.0
            val kept = ArrayList<String>()
            for (i in tokens.indices) {
                acc += weights[i].toDouble()
                if (acc / sum <= f) {
                    kept.add(tokens[i])
                } else {
                    break
                }
            }
            return kept.joinToString(" ")
        }
    }
}
