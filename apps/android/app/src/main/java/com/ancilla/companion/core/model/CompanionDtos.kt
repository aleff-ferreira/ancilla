package com.ancilla.companion.core.model

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

val CompanionJson = Json {
    ignoreUnknownKeys = true
    encodeDefaults = true
    explicitNulls = false
    isLenient = true
}

@Serializable
data class QrPairingPayload(
    val v: Int = 1,
    val serverId: String,
    val pairCode: String,
    val lanUrls: List<String> = emptyList(),
    val remoteUrl: String? = null,
    val certPinSha256: String? = null,
    val expiresAt: Long = 0L,
)

@Serializable
data class PairCompleteRequest(
    val pairCode: String,
    val name: String,
    val platform: String = "android",
)

@Serializable
data class PairCompleteResponse(
    val deviceId: String,
    val deviceToken: String,
    val serverId: String,
    val certPinSha256: String? = null,
    val lanUrls: List<String>? = null,
    val remoteUrl: String? = null,
)

@Serializable
data class CompanionConnectivity(
    val lanUrls: List<String> = emptyList(),
    val tlsPort: Int? = null,
    val certPinSha256: String? = null,
    val remoteUrl: String? = null,
    val tunnelStatus: String = "inactive",
    val serverRole: String? = null,
)

@Serializable
data class PairedDeviceSummary(
    val deviceId: String,
    val name: String,
    val platform: String,
    val createdAt: Long,
    val lastSeenAt: Long? = null,
    val revokedAt: Long? = null,
)

@Serializable
data class MemoryItemDelta(
    val id: String,
    val assistantId: String = "default",
    val kind: String = "fact",
    val scope: Scope? = null,
    val scopeKind: String = "global",
    val scopeKey: String = "",
    val status: String = "active",
    val slot: String? = null,
    val pinned: Boolean = false,
    val text: String = "",
    val basis: String = "explicit",
    val confidence: Double = 1.0,
    val observedAt: Long = 0L,
    val validFrom: Long? = null,
    val validTo: Long? = null,
    val dueAt: Long? = null,
    val commitment: String? = null,
    val revalidateAfterMs: Long? = null,
    val lastConfirmedAt: Long = 0L,
    val supersededBy: String? = null,
    val rev: Int = 1,
    val identifiers: List<String> = emptyList(),
    val digest: String = "",
    val createdAt: Long = 0L,
    val updatedAt: Long = 0L,
)

@Serializable
data class UtteranceSyncRecord(
    val id: Long = 0L,
    val conversationId: String,
    val turn: Int,
    val role: String,
    val source: String,
    val text: String,
    val heard: String? = null,
    val interrupted: Int = 0,
    val at: Long,
    val clientTurnId: String? = null,
    val deviceId: String? = null,
    val serverSeq: Long = 0L,
    val originAt: Long? = null,
    val deletedAt: Long? = null,
)

@Serializable
data class SummaryDelta(
    val id: String = "",
    val period: String = "",
    val count: Int = 0,
    val text: String = "",
)

@Serializable
data class PendingApprovalItem(
    val id: String,
    val source: String = "authorization_hub",
    val kind: String = "tool",
    val title: String,
    val detail: String = "",
    val sessionId: String? = null,
    val approvalId: String? = null,
    val requirementId: JsonElement? = null,
    val taskId: String? = null,
    val allowChoiceId: String? = "once",
    val denyChoiceId: String? = "deny",
    val allowLabel: String = "Allow",
    val denyLabel: String = "Deny",
    val approvalHash: String? = null,
    val createdAt: Long = 0L,
    val createdTurn: Int = 0,
    val inFlightMuse: Boolean = false,
)

@Serializable
data class PendingTaskApprovalView(
    val taskId: String,
    val title: String = "",
    val status: String = "",
    val reason: String = "",
    val stepId: String? = null,
    val approvalHash: String? = null,
)

@Serializable
data class SessionApprovalView(
    val sessionId: String,
    val approvalId: String,
    val requirementId: JsonElement? = null,
    val params: JsonObject? = null,
)

@Serializable
data class ConnectorCardField(
    val name: String = "",
    val value: String = "",
)

@Serializable
data class ConnectorCardFlag(
    val code: String = "",
    val text: String = "",
)

@Serializable
data class ConnectorWriteCardView(
    val id: String,
    val taskId: String? = null,
    val connector: String = "",
    val connectorName: String = "",
    val tool: String = "",
    val what: String = "",
    val target: String? = null,
    val fields: List<ConnectorCardField> = emptyList(),
    val flags: List<ConnectorCardFlag> = emptyList(),
    val hash: String = "",
    val at: Long = 0L,
    val expiresAt: Long = 0L,
    val proposal: Boolean = false,
) {
    fun toPendingApprovalItem(): PendingApprovalItem {
        val src = if (proposal) "connector_proposal" else "connector_question"
        val mappedId = "$src:$id"
        val titleText = buildString {
            append(connectorName.ifBlank { connector }.ifBlank { "Connector" })
            append(": ")
            append(tool.ifBlank { "action" })
            if (!target.isNullOrBlank()) {
                append(" (")
                append(target)
                append(")")
            }
        }
        val prioritizedFields = fields.sortedBy { f ->
            when (f.name) {
                "estimated_cost" -> 0
                "expiration_policy" -> 1
                else -> 2
            }
        }
        val summaryParts = buildList {
            if (what.isNotBlank()) add(what)
            for (f in prioritizedFields.take(10)) {
                if (f.name.isNotBlank() && f.value.isNotBlank()) {
                    add("${f.name}=${f.value.take(160)}")
                }
            }
            for (fl in flags.take(3)) {
                if (fl.text.isNotBlank()) add("Warning: ${fl.text}")
            }
        }
        return PendingApprovalItem(
            id = mappedId,
            source = src,
            kind = if (proposal) "connector-proposal" else "connector-write",
            title = titleText,
            detail = summaryParts.joinToString("\n"),
            approvalId = id,
            taskId = taskId,
            approvalHash = hash.ifBlank { null },
            allowLabel = "Approve",
            denyLabel = "Deny",
            createdAt = at,
        )
    }
}

@Serializable
data class CompanionSyncResponse(
    val serverSeq: Long = 0L,
    val hasMore: Boolean = false,
    val sessionCursor: Long = 0L,
    val nextSessionCursor: Long? = null,
    val wipeBefore: Long = 0L,
    val wipeConversationsBefore: Long = 0L,
    val profile: AssistantProfile? = null,
    val memoryItems: List<MemoryItemDelta> = emptyList(),
    val memoryTombstones: List<String> = emptyList(),
    val deletedMemoryIds: List<String> = emptyList(),
    val tombstoneKey: String? = null,
    val userModelBlocks: List<UserModelBlock> = emptyList(),
    val goals: List<Goal> = emptyList(),
    val conversations: List<ConversationMeta> = emptyList(),
    val utterances: List<UtteranceSyncRecord> = emptyList(),
    val sessions: List<SessionSummary> = emptyList(),
    val sessionEvents: List<SessionEventDelta> = emptyList(),
    val deletedSessions: List<String> = emptyList(),
    val pendingApprovals: List<PendingApprovalItem> = emptyList(),
    val pendingTaskApprovals: List<PendingTaskApprovalView> = emptyList(),
    val sessionApprovals: List<SessionApprovalView> = emptyList(),
    val pendingConnectorApprovals: List<ConnectorWriteCardView> = emptyList(),
    val pendingConnectorProposals: List<ConnectorWriteCardView> = emptyList(),
) {
    fun effectiveSessionCursor(): Long = nextSessionCursor ?: sessionCursor

    fun allPendingApprovals(): List<PendingApprovalItem> {
        val out = LinkedHashMap<String, PendingApprovalItem>()
        for (ap in pendingApprovals) {
            out[ap.id] = ap
        }
        for (task in pendingTaskApprovals) {
            val mappedId = "task:${task.taskId}"
            if (mappedId !in out) {
                out[mappedId] = PendingApprovalItem(
                    id = mappedId,
                    source = "assistant_task",
                    kind = "task",
                    title = task.title.ifBlank { "Task ${task.taskId}" },
                    detail = task.reason,
                    taskId = task.taskId,
                    approvalHash = task.approvalHash,
                    allowLabel = "Approve",
                    denyLabel = "Cancel",
                )
            }
        }
        for (sess in sessionApprovals) {
            val mappedId = "muse:${sess.sessionId}:${sess.approvalId}"
            if (mappedId !in out) {
                out[mappedId] = sess.toPendingApprovalItem(mappedId)
            }
        }
        for (card in pendingConnectorApprovals) {
            val item = card.toPendingApprovalItem()
            if (item.id !in out) out[item.id] = item
        }
        for (prop in pendingConnectorProposals) {
            val item = prop.toPendingApprovalItem()
            if (item.id !in out) out[item.id] = item
        }
        return out.values.toList()
    }
}

private data class OfferedSessionChoice(
    val choiceId: String,
    val label: String?,
    val decision: String?,
    val scope: String?,
)

private fun JsonElement?.asNonBlankString(): String? =
    (this as? JsonPrimitive)
        ?.takeIf { it.isString }
        ?.content
        ?.trim()
        ?.takeIf { it.isNotEmpty() }

fun SessionApprovalView.toPendingApprovalItem(
    mappedId: String = "muse:$sessionId:$approvalId",
): PendingApprovalItem {
    val p = params
    val subjectEl = p?.get("subject")
    val subjectString = subjectEl.asNonBlankString()
    val subjectObj = subjectEl as? JsonObject

    val subjectKind = subjectObj?.get("kind").asNonBlankString()
    val subjectCmd = subjectObj?.get("command").asNonBlankString()
    val subjectPath = subjectObj?.get("path").asNonBlankString()
        ?: subjectObj?.get("filePath").asNonBlankString()
    val subjectHost = subjectObj?.get("host").asNonBlankString()
        ?: subjectObj?.get("url").asNonBlankString()
    val subjectTool = subjectObj?.get("toolName").asNonBlankString()
        ?: subjectObj?.get("tool").asNonBlankString()
    val subjectTitle = subjectObj?.get("title").asNonBlankString()
    val subjectDesc = subjectObj?.get("description").asNonBlankString()
        ?: subjectObj?.get("detail").asNonBlankString()

    val paramTitle = p?.get("title").asNonBlankString()
    val paramCmd = p?.get("command").asNonBlankString()
    val paramPath = p?.get("path").asNonBlankString()
    val paramUrl = p?.get("url").asNonBlankString()
    val paramTool = p?.get("toolName").asNonBlankString()
        ?: p?.get("tool").asNonBlankString()
    val paramMethod = p?.get("method").asNonBlankString()
    val paramReason = p?.get("reason").asNonBlankString()
    val paramDetail = p?.get("detail").asNonBlankString()
    val paramRawArgs = p?.get("rawArgs").asNonBlankString()

    val cmd = subjectCmd ?: paramCmd
    val path = subjectPath ?: paramPath
    val host = subjectHost ?: paramUrl
    val tool = subjectTool ?: paramTool

    val title = paramTitle
        ?: subjectTitle
        ?: subjectString
        ?: when {
            cmd != null -> "Allow command in thread"
            path != null -> if (subjectKind == "fileWrite") "Allow file write" else "Allow file access"
            host != null -> "Allow network access"
            tool != null -> "Allow $tool"
            paramMethod != null -> paramMethod
            else -> "Session approval ($approvalId)"
        }

    val rawDetail = paramReason
        ?: paramDetail
        ?: subjectDesc
        ?: cmd?.take(220)
        ?: path?.take(220)
        ?: host?.take(220)
        ?: paramRawArgs?.take(220)
        ?: subjectKind
        ?: ""
    val detail = if (rawDetail == title) "" else rawDetail

    val choicesArray = (p?.get("availableChoices") as? JsonArray)?.takeIf { it.isNotEmpty() }
        ?: (p?.get("choices") as? JsonArray)
    val offeredChoices = choicesArray?.mapNotNull { el ->
        val obj = el as? JsonObject ?: return@mapNotNull null
        val cid = obj["choiceId"].asNonBlankString() ?: return@mapNotNull null
        OfferedSessionChoice(
            choiceId = cid,
            label = obj["label"].asNonBlankString(),
            decision = obj["decision"].asNonBlankString(),
            scope = obj["scope"].asNonBlankString(),
        )
    }.orEmpty()

    val allowChoice = pickSessionChoice(offeredChoices, allow = true)
    val denyChoice = pickSessionChoice(offeredChoices, allow = false)

    return PendingApprovalItem(
        id = mappedId,
        source = "muse_session",
        kind = "muse-approval",
        title = title,
        detail = detail,
        sessionId = sessionId,
        approvalId = approvalId,
        requirementId = requirementId,
        allowChoiceId = allowChoice?.choiceId ?: "once",
        denyChoiceId = denyChoice?.choiceId ?: "deny",
        allowLabel = allowChoice?.label ?: "Allow",
        denyLabel = denyChoice?.label ?: "Deny",
    )
}

private fun pickSessionChoice(
    choices: List<OfferedSessionChoice>,
    allow: Boolean,
): OfferedSessionChoice? {
    if (choices.isEmpty()) return null
    val byDecision = choices.filter { c ->
        val d = c.decision?.lowercase() ?: return@filter false
        if (allow) {
            d.startsWith("approved") || d == "allow"
        } else {
            d.startsWith("denied") || d == "deny" || d.startsWith("reject") || d.startsWith("cancel")
        }
    }
    if (byDecision.isNotEmpty()) {
        return byDecision.firstOrNull { it.scope.equals("once", ignoreCase = true) }
            ?: byDecision.firstOrNull { it.scope.equals("session", ignoreCase = true) }
            ?: byDecision.first()
    }
    return if (allow) {
        choices.firstOrNull {
            val id = it.choiceId.lowercase()
            id == "once" || id == "allow_once"
        } ?: choices.firstOrNull {
            val id = it.choiceId.lowercase()
            (id.startsWith("allow") || id.startsWith("approve")) &&
                (it.scope.equals("once", ignoreCase = true) || id.contains("once"))
        } ?: choices.firstOrNull {
            val id = it.choiceId.lowercase()
            id.startsWith("allow") || id.startsWith("approve")
        } ?: choices.firstOrNull {
            val lbl = it.label?.lowercase().orEmpty()
            lbl.startsWith("allow") || lbl.startsWith("approve")
        }
    } else {
        choices.firstOrNull {
            val id = it.choiceId.lowercase()
            id == "deny" || id == "deny_once"
        } ?: choices.firstOrNull {
            val id = it.choiceId.lowercase()
            (id.startsWith("deny") || id.startsWith("reject") || id.startsWith("cancel")) &&
                (it.scope.equals("once", ignoreCase = true) || id.contains("once"))
        } ?: choices.firstOrNull {
            val id = it.choiceId.lowercase()
            id.startsWith("deny") || id.startsWith("reject") || id.startsWith("cancel")
        } ?: choices.firstOrNull {
            val lbl = it.label?.lowercase().orEmpty()
            lbl.startsWith("deny") || lbl.startsWith("reject") || lbl.startsWith("cancel")
        }
    }
}

@Serializable
data class SyncTurnInput(
    val clientTurnId: String,
    val conversationId: String,
    val project: String? = null,
    val title: String? = null,
    val museSessionId: String? = null,
    val parentServerSeq: Long = 0L,
    val originAt: Long,
    val userText: String,
    val assistantText: String,
    val heard: String? = null,
    val interrupted: Boolean = false,
)

@Serializable
data class SyncTurnsRequest(
    val deviceId: String,
    val turns: List<SyncTurnInput>,
)

@Serializable
data class SyncTurnsCommitted(
    val clientTurnId: String,
    val conversationId: String,
    val serverSeq: Long,
    val turnNumbers: List<Int> = emptyList(),
    val deduplicated: Boolean = false,
    val skipped: String? = null,
)

@Serializable
data class SyncTurnsResponse(
    val ok: Boolean = true,
    val serverSeq: Long = 0L,
    val committed: List<SyncTurnsCommitted> = emptyList(),
)

@Serializable
data class ConversationTurnRequest(
    val text: String,
    val deviceId: String,
    val clientTurnId: String,
    val source: String = "text",
    val project: String? = null,
    val museSessionId: String? = null,
    val createIfMissing: Boolean = true,
    val title: String? = null,
)

@Serializable
data class ConnectedTurnUtterance(
    val id: Long = 0L,
    val turn: Int = 0,
    val text: String = "",
    val serverSeq: Long = 0L,
)

@Serializable
data class ConversationTurnResponse(
    val ok: Boolean = true,
    val conversationId: String,
    val serverSeq: Long = 0L,
    val replyText: String = "",
    val turn: Int = 0,
    val assistantUtterance: ConnectedTurnUtterance? = null,
    val toolsRan: List<String> = emptyList(),
    val pendingApprovals: List<PendingApprovalItem> = emptyList(),
    val deduplicated: Boolean = false,
) {
    fun effectiveReplyText(): String = replyText.ifBlank { assistantUtterance?.text.orEmpty() }
}

@Serializable
data class ApprovalsDecideRequest(
    val sessionId: String,
    val approvalId: String,
    val requirementId: JsonElement,
    val choiceId: String,
    val feedback: String? = null,
)

@Serializable
data class CompanionApprovalDecideRequest(
    val allow: Boolean,
)

@Serializable
data class AssistantTaskApproveRequest(
    val action: String = "approve",
    val note: String? = null,
    val approvalHash: String? = null,
)

@Serializable
data class ConnectorWriteAnswerRequest(
    val answer: String,
)

@Serializable
data class SseEnvelope(
    val type: String,
    val version: String? = null,
    val sessionId: String? = null,
    val taskId: String? = null,
    val status: String? = null,
    val approval: PendingApprovalItem? = null,
    val current: PendingApprovalItem? = null,
    val pending: List<PendingApprovalItem>? = null,
    val conversationId: String? = null,
    val turn: Int? = null,
    val role: String? = null,
    val serverSeq: Long? = null,
    val source: String? = null,
)

data class SseReductionResult(
    val pendingApprovals: List<PendingApprovalItem>,
    val shouldSync: Boolean,
)

object CompanionSseReducer {
    fun reduce(
        existingApprovals: List<PendingApprovalItem>,
        envelope: SseEnvelope,
    ): SseReductionResult = when (envelope.type) {
        "approval" -> {
            val ap = envelope.approval
            val updated = if (ap != null) {
                existingApprovals.filterNot { it.id == ap.id } + ap
            } else {
                existingApprovals
            }
            SseReductionResult(pendingApprovals = updated, shouldSync = false)
        }

        "companion-approval" -> {
            val incomingPending = envelope.pending
            val updated = if (incomingPending != null) {
                val normalized = incomingPending.map { it.copy(source = "authorization_hub") }
                existingApprovals.filterNot { it.source == "authorization_hub" } + normalized
            } else {
                val current = envelope.current?.copy(source = "authorization_hub")
                if (current != null) {
                    existingApprovals.filterNot { it.id == current.id } + current
                } else {
                    existingApprovals
                }
            }
            SseReductionResult(pendingApprovals = updated, shouldSync = false)
        }

        "companion-turn", "session-status", "sessions-changed", "assistant" -> {
            SseReductionResult(pendingApprovals = existingApprovals, shouldSync = true)
        }

        else -> {
            SseReductionResult(pendingApprovals = existingApprovals, shouldSync = false)
        }
    }
}
