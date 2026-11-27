package com.ancilla.companion.core.voice

object VoiceText {

    data class Speakable(val text: String, val visual: Boolean)

    private val PT_WORDS = setOf(
        "e", "\u00e9", "o", "os", "as", "um", "uma", "de", "do", "da", "dos", "das", "em", "no", "na", "nos", "nas",
        "que", "para", "pra", "com", "n\u00e3o", "nao", "sim", "eu", "voc\u00ea", "voce", "ele", "ela", "n\u00f3s",
        "meu", "minha", "seu", "sua", "isso", "isto", "esse", "essa", "este", "esta", "aqui", "ali", "mas", "ou",
        "porque", "quando", "como", "onde", "quem", "qual", "quais", "tamb\u00e9m", "tambem", "j\u00e1", "ja", "muito",
        "mais", "menos", "bem", "ent\u00e3o", "entao", "obrigado", "obrigada", "ol\u00e1", "ola", "bom", "boa", "dia",
        "por", "favor", "pode", "poderia", "quero", "preciso", "tenho", "est\u00e1", "s\u00e3o", "sao", "foi", "ser",
        "ter", "fazer", "vai", "vou", "vamos", "tudo", "nada", "algo", "hoje", "amanh\u00e3", "amanha", "ontem", "agora",
    )

    private val EN_WORDS = setOf(
        "the", "an", "and", "or", "but", "of", "to", "in", "on", "at", "for", "with", "is", "are", "was", "were",
        "be", "been", "it", "this", "that", "these", "those", "i", "you", "he", "she", "we", "they", "my", "your",
        "his", "her", "our", "their", "me", "do", "does", "did", "have", "has", "had", "not", "yes", "what", "when",
        "where", "who", "why", "how", "which", "can", "could", "would", "should", "will", "shall", "please", "thanks",
        "thank", "hello", "hi", "just", "so", "if", "then", "there", "here", "now", "today", "tomorrow", "yesterday",
        "about", "from", "by", "as", "up", "out", "some", "any",
    )

    private val ES_WORDS = setOf(
        "el", "la", "los", "las", "un", "una", "del", "al", "en", "con", "sin", "pero", "porque", "cuando", "donde",
        "d\u00f3nde", "quien", "qui\u00e9n", "cual", "cu\u00e1l", "cuales", "cu\u00e1les", "qu\u00e9", "c\u00f3mo", "yo",
        "t\u00fa", "tu", "usted", "ustedes", "\u00e9l", "ella", "nosotros", "mi", "mis", "tus", "sus", "esto", "eso",
        "aquel", "aqu\u00ed", "all\u00ed", "ah\u00ed", "tambi\u00e9n", "muy", "m\u00e1s", "bien", "entonces", "gracias",
        "hola", "buenos", "buenas", "d\u00edas", "puede", "puedes", "puedo", "podr\u00eda", "quiero", "necesito",
        "tengo", "tienes", "tiene", "est\u00e1n", "estoy", "son", "fue", "hacer", "voy", "todo", "hoy", "ma\u00f1ana",
        "ayer", "ahora", "despu\u00e9s", "s\u00ed", "vale",
    )

    private val WORD_RE = Regex("""[\p{L}\p{N}]+(?:['\u2019][\p{L}]+)*""")

    fun wordsOf(text: String): List<String> =
        WORD_RE.findAll(text.lowercase()).map { it.value.replace('\u2019', '\'') }.toList()

    fun guessLanguage(text: String): String {
        val words = wordsOf(text)
        if (words.isEmpty()) return "unknown"
        var pt = 0.0
        var en = 0.0
        var es = 0.0
        for (w in words) {
            val inPt = w in PT_WORDS
            val inEn = w in EN_WORDS
            val inEs = w in ES_WORDS
            val count = (if (inPt) 1 else 0) + (if (inEn) 1 else 0) + (if (inEs) 1 else 0)
            if (count == 1) {
                when {
                    inPt -> pt += 1.0
                    inEn -> en += 1.0
                    inEs -> es += 1.0
                }
            } else if (count == 2 && !inEn) {
                if (inPt) pt += 0.5
                if (inEs) es += 0.5
            }
        }
        pt += Regex("""[\u00e3\u00f5\u00e7\u00e2\u00ea\u00f4\u00e0]""", RegexOption.IGNORE_CASE).findAll(text).count().coerceAtMost(3)
        es += Regex("""[\u00f1\u00bf\u00a1]""", RegexOption.IGNORE_CASE).findAll(text).count().coerceAtMost(3)
        val acute = Regex("""[\u00e1\u00e9\u00ed\u00f3\u00fa]""", RegexOption.IGNORE_CASE).findAll(text).count().coerceAtMost(3)
        if (acute > 0) {
            if (es > pt) es += acute else pt += acute
        }
        val best = maxOf(pt, en, es)
        if (best < 1.0) return "unknown"
        val winners = (if (pt == best) 1 else 0) + (if (en == best) 1 else 0) + (if (es == best) 1 else 0)
        if (winners > 1) return "unknown"
        return when (best) {
            pt -> "pt"
            es -> "es"
            else -> "en"
        }
    }

    fun toSpeakable(markdown: String, lang: String = "unknown"): Speakable {
        var visual = false
        fun left(): String {
            visual = true
            return " "
        }

        var text = markdown.replace("\r", "")
        text = text.replace(Regex("""```[\s\S]*?(?:```|$)""")) { left() }
        text = text.replace(Regex("""^\s*\|.*\|\s*$""", RegexOption.MULTILINE)) { left() }
        text = text.replace(Regex("""`([^`]+)`""")) { m ->
            val code = m.groupValues[1]
            if (code.length > 24 || Regex("""[{}();=<>\\/]""").containsMatchIn(code)) left() else code
        }
        text = text.replace(Regex("""!\[[^\]]*\]\([^)]*\)""")) { left() }
        text = text.replace(Regex("""\[([^\]]+)\]\([^)]*\)"""), "$1")
        text = text.replace(Regex("""https?://[^\s)]+""", RegexOption.IGNORE_CASE)) {
            visual = true
            when (lang) {
                "pt" -> "um link"
                "es" -> "un enlace"
                else -> "a link"
            }
        }
        text = text.replace(Regex("""^\s{0,3}#{1,6}\s+""", RegexOption.MULTILINE), "")
        text = text.replace(Regex("""^\s*[-*+]\s+""", RegexOption.MULTILINE), "")
        text = text.replace(Regex("""^\s*\d+[.)]\s+""", RegexOption.MULTILINE), "")
        text = text.replace(Regex("""(\*\*|__)(.*?)\1"""), "$2")
        text = text.replace(Regex("""(\*|_)(.*?)\1"""), "$2")
        text = text.replace(Regex("""~~(.*?)~~"""), "$1")
        text = text.replace(Regex("""^>\s?""", RegexOption.MULTILINE), "")
        text = text.replace(Regex("""<[^>]+>"""), " ")
        text = text.replace(Regex("""[\uD83C-\uDBFF][\uDC00-\uDFFF]|[\u2600-\u27BF\uFE0F\u200D]"""), "")
        text = text.replace(Regex("""->|=>"""), ", ")
        text = text.replace(Regex("""[ \t]*\n[ \t]*"""), "\n").replace(Regex("""[ \t]+"""), " ")
        return Speakable(text = text.trim(), visual = visual)
    }
}
