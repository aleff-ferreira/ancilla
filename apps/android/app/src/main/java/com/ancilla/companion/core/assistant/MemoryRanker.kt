package com.ancilla.companion.core.assistant

import com.ancilla.companion.core.model.Basis
import com.ancilla.companion.core.model.MemoryItem
import com.ancilla.companion.core.model.MemoryKind
import com.ancilla.companion.core.model.MemoryStatus
import com.ancilla.companion.core.model.RetrievalQuery
import com.ancilla.companion.core.model.RetrievedMemory
import com.ancilla.companion.core.model.Scope
import com.ancilla.companion.core.model.ScopeKind
import kotlin.math.max
import kotlin.math.pow

object MemoryRanker {
    private const val DAY_MS = 86_400_000L

    private fun halfLifeDays(kind: MemoryKind): Double = when (kind) {
        MemoryKind.working -> 2.0
        MemoryKind.event -> 45.0
        MemoryKind.fact -> 400.0
        MemoryKind.preference -> 400.0
        MemoryKind.decision -> 180.0
        MemoryKind.commitment -> Double.POSITIVE_INFINITY
        MemoryKind.constraint -> Double.POSITIVE_INFINITY
        MemoryKind.procedure -> Double.POSITIVE_INFINITY
    }

    private val ASKS_PATTERNS = listOf(
        Regex("""\bdo you (?:still )?(?:remember|recall)\b""", RegexOption.IGNORE_CASE),
        Regex("""\bwhat(?:'s| is| was| were| are) (?:my|our)\b""", RegexOption.IGNORE_CASE),
        Regex("""\bdid i (?:tell|say|mention|ask|decide)\b""", RegexOption.IGNORE_CASE),
        Regex("""\blast time (?:we|i)\b|\bearlier (?:we|i|you)\b|\bpreviously (?:we|i|you)\b|\bwe (?:discussed|agreed|decided)\b""", RegexOption.IGNORE_CASE),
        Regex("""\bwhat do you know about me\b|\bwho am i\b""", RegexOption.IGNORE_CASE),
        Regex("""\bas i (?:told|said|mentioned)\b|\bremind me what\b""", RegexOption.IGNORE_CASE),
        Regex("""\b(?:voc[êe] )?(?:ainda )?(?:se )?lembra\b""", RegexOption.IGNORE_CASE),
        Regex("""\bqual (?:[ée]|era) (?:o |a )?(?:meu|minha|nosso|nossa)\b""", RegexOption.IGNORE_CASE),
        Regex("""\bo que voc[êe] sabe sobre mim\b|\bquem sou eu\b""", RegexOption.IGNORE_CASE),
        Regex("""\b(?:te )?acuerdas\b|\brecuerdas\b""", RegexOption.IGNORE_CASE),
        Regex("""\bcu[áa]l (?:es|era) (?:mi|nuestro|nuestra)\b""", RegexOption.IGNORE_CASE),
        Regex("""\bqu[ée] sabes (?:de|sobre) m[íi]\b|\bqui[ée]n soy\b""", RegexOption.IGNORE_CASE),
    )

    private val BROAD_PATTERNS = listOf(
        Regex("""\bwhat do you know about me\b""", RegexOption.IGNORE_CASE),
        Regex("""\bwho am i\b""", RegexOption.IGNORE_CASE),
        Regex("""\bwhat (?:are|were) my (?:rules|preferences|constraints|standing rules|goals)\b""", RegexOption.IGNORE_CASE),
        Regex("""\bwhat have i (?:told|said to) you\b""", RegexOption.IGNORE_CASE),
        Regex("""\btell me (?:everything|all) you (?:remember|know)\b""", RegexOption.IGNORE_CASE),
        Regex("""\bwhat (?:do|did) you (?:remember|have saved)\b""", RegexOption.IGNORE_CASE),
        Regex("""\bo que voc[êe] sabe sobre mim\b""", RegexOption.IGNORE_CASE),
        Regex("""\bquem sou eu\b""", RegexOption.IGNORE_CASE),
        Regex("""\bquais s[ãa]o (?:as )?minhas (?:regras|prefer[êe]ncias|restri[cç][õo]es|metas)\b""", RegexOption.IGNORE_CASE),
        Regex("""\bqu[ée] sabes (?:de|sobre) m[íi]\b""", RegexOption.IGNORE_CASE),
        Regex("""\bqui[ée]n soy\b""", RegexOption.IGNORE_CASE),
        Regex("""\bcu[áa]les son mis (?:reglas|preferencias|restricciones|metas)\b""", RegexOption.IGNORE_CASE),
    )

    fun asksAboutMemory(text: String): Boolean = ASKS_PATTERNS.any { it.containsMatchIn(text) }

    fun asksForEverything(text: String): Boolean = BROAD_PATTERNS.any { it.containsMatchIn(text) }

    fun visibleScopes(account: String? = null, project: String? = null, thread: String? = null): List<Scope> {
        val out = mutableListOf(Scope.GLOBAL)
        if (!account.isNullOrBlank()) out += Scope(ScopeKind.account, account)
        if (!project.isNullOrBlank()) out += Scope(ScopeKind.project, project)
        if (!thread.isNullOrBlank()) out += Scope(ScopeKind.thread, thread)
        return out
    }

    fun eligible(item: MemoryItem, query: RetrievalQuery): Boolean {
        if (item.status == MemoryStatus.deleted || item.status == MemoryStatus.pending) return false
        val visible = query.scopes.map { it.keyString() }.toSet()
        if (item.scope.keyString() !in visible) return false
        val asOf = query.asOf
        if (asOf != null) {
            if (item.observedAt > asOf) return false
            if (item.validFrom != null && item.validFrom > asOf) return false
            if (item.validTo != null && item.validTo <= asOf) return false
            return true
        }
        if (item.status == MemoryStatus.superseded && !query.history) return false
        if (item.status != MemoryStatus.superseded && item.commitment != null && item.commitment != "open") return false
        if (!query.history) {
            if (item.validFrom != null && item.validFrom > query.now) return false
            if (item.validTo != null && item.validTo <= query.now) return false
        }
        return true
    }

    fun isStale(item: MemoryItem, now: Long): Boolean {
        val reval = item.revalidateAfterMs ?: return false
        return now - item.lastConfirmedAt > reval
    }

    fun isDueSoon(item: MemoryItem, now: Long): Boolean {
        return item.kind == MemoryKind.commitment &&
            item.commitment == "open" &&
            item.dueAt != null &&
            item.dueAt - now <= 3 * DAY_MS
    }

    private fun scopeBoost(kind: ScopeKind): Double = when (kind) {
        ScopeKind.thread -> 0.15
        ScopeKind.project -> 0.10
        ScopeKind.account -> 0.05
        ScopeKind.global -> 0.0
    }

    private fun kindBoost(kind: MemoryKind): Double = when (kind) {
        MemoryKind.constraint -> 0.20
        MemoryKind.preference -> 0.10
        MemoryKind.commitment -> 0.05
        MemoryKind.procedure -> 0.05
        MemoryKind.decision -> 0.04
        MemoryKind.fact -> 0.02
        MemoryKind.event -> 0.0
        MemoryKind.working -> 0.08
    }

    data class Hit(
        val item: MemoryItem,
        val lexical: Double,
        val by: String? = null,
        val via: String? = null,
    )

    fun rankMemories(query: RetrievalQuery, hits: List<Hit>): List<RetrievedMemory> {
        val q = TextToolkit.tokenSet(query.text)
        val lower = query.text.lowercase()
        val out = ArrayList<RetrievedMemory>()

        for (hit in hits) {
            val item = hit.item
            if (!eligible(item, query)) continue
            val why = ArrayList<String>()
            var score = 0.0
            if (hit.lexical > 0.0) {
                score += 0.55 * hit.lexical
                when (hit.by) {
                    "meaning" -> why += "close in meaning"
                    "graph" -> why += "linked via ${hit.via ?: "graph"}"
                    else -> why += "text match"
                }
            }
            val itemTokens = TextToolkit.tokenSet(item.text)
            val overlap = TextToolkit.containment(q, itemTokens)
            if (overlap > 0.0) {
                score += 0.20 * overlap
                if (hit.lexical == 0.0) why += "words in common"
            }
            val exactIds = item.identifiers.filter { it.lowercase() in lower }
            if (exactIds.isNotEmpty()) {
                score += 0.35
                why += "identifier ${exactIds.first()}"
            }
            if (item.pinned) {
                score += 0.40
                why += "pinned"
            }
            if (isDueSoon(item, query.now)) {
                score += 0.35
                why += "due soon"
            }
            if (item.kind == MemoryKind.constraint) why += "standing rule"
            score += scopeBoost(item.scope.kind) + kindBoost(item.kind)

            val half = halfLifeDays(item.kind)
            val ageDays = max(0.0, ((query.asOf ?: query.now) - item.observedAt).toDouble() / DAY_MS.toDouble())
            val decay = if (half.isInfinite()) 1.0 else max(0.3, 0.5.pow(ageDays / half))
            score *= decay * (0.6 + 0.4 * item.confidence)

            if (item.basis == Basis.inferred) {
                score *= 0.6
                why += "tentative"
            }
            val stale = query.asOf == null && isStale(item, query.now)
            if (stale) {
                score *= 0.85
                why += "may be out of date"
            }
            if (item.status == MemoryStatus.contested) why += "disputed"
            if (item.status == MemoryStatus.superseded) why += "history"

            if (score > 0.0) {
                out += RetrievedMemory(item = item, score = score, why = why, stale = stale)
            }
        }

        out.sortWith(compareByDescending<RetrievedMemory> { it.score }.thenByDescending { it.item.observedAt })
        return diversify(out, query.limit)
    }

    private fun diversify(sorted: List<RetrievedMemory>, limit: Int?): List<RetrievedMemory> {
        val maxKeep = if (limit != null && limit > 0) limit else Int.MAX_VALUE
        val kept = ArrayList<RetrievedMemory>()
        val sets = ArrayList<Set<String>>()
        for (m in sorted) {
            if (kept.size >= maxKeep) break
            val t = TextToolkit.tokenSet(m.item.text)
            var repeats = false
            for (i in kept.indices) {
                val k = kept[i]
                if (k.item.kind != m.item.kind || k.item.status != m.item.status) continue
                val other = sets[i]
                var both = 0
                for (w in t) {
                    if (w in other) both += 1
                }
                if (t.isNotEmpty() && both.toDouble() / max(t.size, other.size).toDouble() >= 0.85) {
                    repeats = true
                    break
                }
            }
            if (!repeats) {
                kept += m
                sets += t
            }
        }
        return kept
    }
}
