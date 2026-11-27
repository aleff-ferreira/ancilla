package com.ancilla.companion.core.assistant

import kotlin.math.ln

object SecretFilter {

    private val NOT_A_PASSWORD = setOf(
        "required", "stored", "set", "enabled", "disabled", "empty", "hashed", "salted",
        "encrypted", "rotated", "managed", "optional", "none", "unset", "missing", "expired",
        "valid", "invalid", "the", "a", "an", "in", "on", "not", "never", "always", "must",
        "should", "will", "is", "are", "to", "for", "of", "and", "or", "kept", "saved",
        "shared", "safe", "secret", "private", "long", "short", "strong", "weak",
    )

    private data class Shape(val kind: String, val test: Regex)

    private val SHAPES = listOf(
        Shape("private key", Regex("""-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----""")),
        Shape("cloud access key", Regex("""\b(?:AKIA|ASIA)[0-9A-Z]{16}\b""")),
        Shape("access token", Regex("""\bgh[pousr]_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b""")),
        Shape("api key", Regex("""\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}\b""")),
        Shape("chat token", Regex("""\bxox[abprs]-[A-Za-z0-9-]{10,}\b""")),
        Shape("api key", Regex("""\bAIza[0-9A-Za-z_-]{30,}\b""")),
        Shape("payment key", Regex("""\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}\b""")),
        Shape("signed token", Regex("""\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b""")),
        Shape("bearer token", Regex("""\bBearer\s+[A-Za-z0-9._~+/=-]{20,}""")),
        Shape("connection string", Regex("""\b[a-z][a-z0-9+.-]*://[^\s:@/]+:[^\s@/]{3,}@[^\s/]+""", RegexOption.IGNORE_CASE)),
        Shape("national id", Regex("""\b\d{3}-\d{2}-\d{4}\b""")),
        Shape("national id", Regex("""\b\d{3}\.\d{3}\.\d{3}-\d{2}\b""")),
        Shape("company id", Regex("""\b\d{2}\.\d{3}\.\d{3}/\d{4}-\d{2}\b""")),
    )

    private val PASSWORD_SAID = Regex(
        """\b(?:password|passwd|pwd|passphrase|senha)\b\s*(?:is|was|=|:|->)\s*["'`]?([^\s"'`,;]{4,})""",
        RegexOption.IGNORE_CASE,
    )
    private val PASSWORD_BARE = Regex(
        """\b(?:password|passwd|pwd|passphrase|senha)\b\s+["'`]?([^\s"'`,;]{6,})""",
        RegexOption.IGNORE_CASE,
    )
    private val PIN_SAID = Regex(
        """\b(?:pin|pin code)\b\s*(?:is|=|:)\s*(\d{4,8})\b""",
        RegexOption.IGNORE_CASE,
    )
    private val KEY_WORDS = Regex(
        """\b(?:api[ _-]?key|secret[ _-]?key|access[ _-]?key|private[ _-]?key|ssh[ _-]?key|auth(?:orization)?[ _-]?token|access[ _-]?token|refresh[ _-]?token|client[ _-]?secret|secret|token|credentials?)\b\s*(?:is|was|=|:|->)\s*["'`]?([^\s"'`,;]{8,})""",
        RegexOption.IGNORE_CASE,
    )

    private val CARD_CANDIDATE = Regex("""\b(?:\d[ -]?){13,19}\b""")
    private val IBAN_CANDIDATE = Regex("""\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{2,6}){3,8}\b""")
    private val HIGH_ENTROPY_TOKEN = Regex("""[A-Za-z0-9+/_=-]{28,}""")

    private val ALPHA_RE = Regex("""[A-Za-z]""")
    private val DIGIT_RE = Regex("""[0-9]""")
    private val NON_ALPHA_RE = Regex("""[^A-Za-z]""")
    private val KEY_SYMBOL_RE = Regex("""[0-9_\-+/=]""")
    private val HEX_HASH_RE = Regex("""^[0-9a-f]{32,64}$""", RegexOption.IGNORE_CASE)
    private val PURE_ALPHA_RE = Regex("""^[A-Za-z]+$""")
    private val PURE_DIGITS_RE = Regex("""^[0-9]+$""")
    private val SLASH_PATH_RE = Regex("""^[\w./-]+$""")
    private val TRAILING_PUNCT_RE = Regex("""[.!?]+$""")

    fun entropy(value: String): Double {
        if (value.isEmpty()) return 0.0
        val counts = HashMap<Char, Int>()
        for (ch in value) {
            counts[ch] = (counts[ch] ?: 0) + 1
        }
        var bits = 0.0
        val len = value.length.toDouble()
        for (n in counts.values) {
            val p = n / len
            bits -= p * (ln(p) / ln(2.0))
        }
        return bits
    }

    fun luhn(digits: String): Boolean {
        if (digits.isEmpty()) return false
        var sum = 0
        var alt = false
        for (i in digits.length - 1 downTo 0) {
            var d = digits[i].code - 48
            if (d !in 0..9) return false
            if (alt) {
                d *= 2
                if (d > 9) d -= 9
            }
            sum += d
            alt = !alt
        }
        return sum % 10 == 0
    }

    fun ibanOk(raw: String): Boolean {
        val s = raw.replace(Regex("""\s+"""), "").uppercase()
        if (!Regex("""^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$""").matches(s)) return false
        val moved = s.substring(4) + s.substring(0, 4)
        var rest = 0
        for (ch in moved) {
            val v = if (ch >= 'A') ch.code - 55 else ch.code - 48
            rest = if (v >= 10) {
                (rest * 100 + v) % 97
            } else {
                (rest * 10 + v) % 97
            }
        }
        return rest == 1
    }

    private fun looksLikeKeyValue(value: String): Boolean {
        return value.length >= 12 &&
            ALPHA_RE.containsMatchIn(value) &&
            KEY_SYMBOL_RE.containsMatchIn(value) &&
            entropy(value) >= 3.0
    }

    fun looksSecret(text: String): String? {
        for (shape in SHAPES) {
            if (shape.test.containsMatchIn(text)) return shape.kind
        }

        PASSWORD_SAID.find(text)?.let { said ->
            val value = said.groupValues[1].replace(TRAILING_PUNCT_RE, "")
            if (
                value.length >= 4 &&
                !NOT_A_PASSWORD.contains(value.lowercase()) &&
                (DIGIT_RE.containsMatchIn(value) || NON_ALPHA_RE.containsMatchIn(value) || value.length >= 8)
            ) {
                return "password"
            }
        }

        PASSWORD_BARE.find(text)?.let { bare ->
            val value = bare.groupValues[1].replace(TRAILING_PUNCT_RE, "")
            if (
                !NOT_A_PASSWORD.contains(value.lowercase()) &&
                ALPHA_RE.containsMatchIn(value) &&
                DIGIT_RE.containsMatchIn(value)
            ) {
                return "password"
            }
        }

        if (PIN_SAID.containsMatchIn(text)) return "pin"

        KEY_WORDS.find(text)?.let { key ->
            val cleanVal = key.groupValues[1].replace(TRAILING_PUNCT_RE, "")
            if (looksLikeKeyValue(cleanVal)) return "secret key"
        }

        for (m in CARD_CANDIDATE.findAll(text)) {
            val digits = m.value.replace(Regex("""[ -]"""), "")
            if (digits.length in 13..19 && luhn(digits)) return "card number"
        }

        for (m in IBAN_CANDIDATE.findAll(text)) {
            if (ibanOk(m.value)) return "bank account"
        }

        for (m in HIGH_ENTROPY_TOKEN.findAll(text)) {
            val value = m.value
            if (HEX_HASH_RE.matches(value) && (value.length == 40 || value.length == 64 || value.length == 32)) continue
            if (PURE_ALPHA_RE.matches(value) || PURE_DIGITS_RE.matches(value)) continue
            if ('/' in value && !('+' in value || '=' in value) && SLASH_PATH_RE.matches(value)) continue
            if (entropy(value) >= 4.0) return "secret string"
        }

        return null
    }
}
