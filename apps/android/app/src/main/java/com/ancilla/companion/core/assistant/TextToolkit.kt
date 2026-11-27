package com.ancilla.companion.core.assistant

import java.security.MessageDigest
import java.text.Normalizer
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

object TextToolkit {

    private val DIACRITICS_RE = Regex("""[\u0300-\u036f]""")
    private val WHITESPACE_RE = Regex("""\s+""")

    val STOPWORDS: Set<String> = (
        "a an the and or but if then else of to in on at by for with from as is are was were be been being am do does did done have has had " +
            "i me my mine we us our you your it its this that these those there here so than too very can could should would will shall may might must " +
            "not no yes just also about into over under up down out off again more most some any all each other such only own same what which who whom " +
            "when where why how please thanks thank " +
            "o os um uma uns umas da dos das na nos nas por para com sem que se mas ou como mais muito tambem eu meu minha meus minhas voce voces " +
            "seu sua seus suas isso isto esse essa este esta aquilo aquele aquela sao estou estao foi tenho pelo pela pelos pelas sobre entre " +
            "qual quais quem onde quando porque " +
            "el la los las un una unos unas del al en con pero muy yo mi mis tu tus su sus esto eso ese esa es soy eres estan fue tengo tiene " +
            "cual cuales quien donde cuando"
        ).split(" ").toSet()

    fun squash(text: String): String = text.replace(WHITESPACE_RE, " ").trim()

    fun fold(text: String): String {
        val decomposed = Normalizer.normalize(text, Normalizer.Form.NFKD)
        return DIACRITICS_RE.replace(decomposed, "")
            .replace('\u2018', '\'')
            .replace('\u2019', '\'')
            .replace('\u02bc', '\'')
            .replace('\u201c', '"')
            .replace('\u201d', '"')
            .lowercase()
    }

    fun stem(word: String): String {
        var w = word
        if (w.length <= 3) return w
        if (w.endsWith("coes") && w.length > 6) return "${w.dropLast(4)}cao"
        if (w.endsWith("oes") && w.length > 5) return "${w.dropLast(3)}ao"
        if (w.endsWith("ais") && w.length > 5) return "${w.dropLast(3)}al"
        if (w.endsWith("eis") && w.length > 5) return "${w.dropLast(3)}el"
        if (w.endsWith("ies") && w.length > 4) return "${w.dropLast(3)}y"
        if (w.endsWith("sses")) return w.dropLast(2)
        if (w.endsWith("ing") && w.length > 5) {
            w = w.dropLast(3)
            if (Regex("""(.)\1$""").containsMatchIn(w) && !Regex("""(ss|ll|zz)$""").containsMatchIn(w)) {
                w = w.dropLast(1)
            }
            return w
        }
        if (w.endsWith("ed") && w.length > 4) {
            w = w.dropLast(2)
            if (Regex("""(.)\1$""").containsMatchIn(w) && !Regex("""(ss|ll|zz)$""").containsMatchIn(w)) {
                w = w.dropLast(1)
            }
            return w
        }
        if (w.endsWith("es") && Regex("""(s|x|z|ch|sh)es$""").containsMatchIn(w)) return w.dropLast(2)
        if (w.endsWith("s") && !w.endsWith("ss") && !w.endsWith("us") && !w.endsWith("is")) return w.dropLast(1)
        if (w.endsWith("ly") && w.length > 5) return w.dropLast(2)
        return w
    }

    fun expandContractions(text: String): String {
        return text
            .replace(Regex("""\bcan't\b"""), "cannot")
            .replace(Regex("""\bwon't\b"""), "will not")
            .replace(Regex("""\bshan't\b"""), "shall not")
            .replace(Regex("""\b(\w+)n't\b"""), "$1 not")
            .replace(Regex("""\b(\w+)'(?:ll|ve|re|d|m)\b"""), "$1")
    }

    private val SPLIT_RE = Regex("""[^a-z0-9._\-/\\@#:]+""")
    private val TRIM_PUNCT_RE = Regex("""^[._\-/\\:]+|[._\-/\\:]+$""")
    private val IDENTIFIER_MARKER_RE = Regex("""[._\-/\\@#:]""")

    fun tokens(text: String): List<String> {
        val out = ArrayList<String>()
        for (raw in expandContractions(fold(text)).split(SPLIT_RE)) {
            val word = raw.replace(TRIM_PUNCT_RE, "")
            if (word.isEmpty() || word in STOPWORDS) continue
            out += if (IDENTIFIER_MARKER_RE.containsMatchIn(word)) word else stem(word)
        }
        return out
    }

    fun tokenSet(text: String): Set<String> = tokens(text).toSet()

    fun containment(a: Set<String>, b: Set<String>): Double {
        if (a.isEmpty()) return 0.0
        var both = 0
        for (word in a) {
            if (word in b) both += 1
        }
        return both.toDouble() / a.size.toDouble()
    }

    fun digest(text: String): String {
        val norm = fold(text)
            .split(SPLIT_RE)
            .map { it.replace(TRIM_PUNCT_RE, "") }
            .filter { it.isNotEmpty() }
            .joinToString(" ")
        val bytes = MessageDigest.getInstance("SHA-256").digest(norm.toByteArray(Charsets.UTF_8))
        return bytes.joinToString("") { "%02x".format(it) }.take(32)
    }

    fun fingerprint(text: String, scope: String): String {
        val payload = "$scope\u0000${digest(text)}"
        val bytes = MessageDigest.getInstance("SHA-256").digest(payload.toByteArray(Charsets.UTF_8))
        return bytes.joinToString("") { "%02x".format(it) }.take(32)
    }

    fun fingerprint(text: String, scope: String, key: String): String {
        val payload = "$scope\u0000${digest(text)}"
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(key.toByteArray(Charsets.UTF_8), "HmacSHA256"))
        val bytes = mac.doFinal(payload.toByteArray(Charsets.UTF_8))
        return bytes.joinToString("") { "%02x".format(it) }.take(32)
    }
}
