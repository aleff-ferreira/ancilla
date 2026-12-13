package com.ancilla.companion.ui

import com.ancilla.companion.core.data.ContinuityStore
import com.ancilla.companion.core.security.CredentialStore
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.util.concurrent.atomic.AtomicLong

class ConversationSelectionCoordinator(
    private val scope: CoroutineScope,
    private val store: ContinuityStore,
    private val credentialStore: CredentialStore,
    private val uiState: MutableStateFlow<CompanionUiState>,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val beforeRefreshReadHook: (suspend () -> Unit)? = null,
) {
    val selectionGeneration = AtomicLong(0L)
    val pairEpoch = AtomicLong(0L)

    @Volatile
    var pendingConversationId: String? = null
        private set

    @Volatile
    var selectConversationJob: Job? = null
        private set

    private val conversationSelectMutex = Mutex()
    private val storeRefreshMutex = Mutex()

    fun selectConversation(conversationId: String): Job {
        val gen = selectionGeneration.incrementAndGet()
        pendingConversationId = conversationId
        uiState.update { state ->
            state.copy(
                activeConversationId = conversationId,
                utterances = if (state.activeConversationId == conversationId) state.utterances else emptyList(),
                activeTab = CompanionTab.CALL,
            )
        }
        selectConversationJob?.cancel()
        val job = scope.launch(ioDispatcher) {
            conversationSelectMutex.withLock {
                if (selectionGeneration.get() != gen) return@withLock
                store.ensureConversation(conversationId)
                val convs = store.listConversations()
                val utterances = store.listUtterances(conversationId)
                if (selectionGeneration.get() != gen) return@withLock
                uiState.update { state ->
                    if (selectionGeneration.get() != gen || state.activeConversationId != conversationId) {
                        state
                    } else {
                        state.copy(
                            conversations = convs,
                            activeConversationId = conversationId,
                            utterances = utterances,
                            activeTab = CompanionTab.CALL,
                        )
                    }
                }
                if (selectionGeneration.get() == gen && pendingConversationId == conversationId) {
                    pendingConversationId = null
                }
            }
        }
        selectConversationJob = job
        return job
    }

    suspend fun refreshFromStore() {
        storeRefreshMutex.withLock {
            val epochBefore = pairEpoch.get()
            val genBefore = selectionGeneration.get()
            val activeBefore = uiState.value.activeConversationId
            val pending = pendingConversationId

            val creds = credentialStore.load()
            val convs = store.listConversations()
            beforeRefreshReadHook?.invoke()
            if (pairEpoch.get() != epochBefore) return@withLock
            val profile = store.getProfile()
            val goals = store.listGoals()
            val memoryCount = store.listMemories().size
            val sessions = store.listSessions()
            val pendingApprovals = store.listPendingApprovals()
            val orchestratorRuns = store.listOrchestratorRuns()

            val candidateConvId = pending ?: activeBefore
            val resolvedConvId = candidateConvId
                .takeIf { id -> id == "default" || id == pending || convs.any { it.id == id } }
                ?: convs.firstOrNull()?.id
                ?: "default"
            val utterances = store.listUtterances(resolvedConvId)

            uiState.update { state ->
                if (pairEpoch.get() != epochBefore) return@update state
                val selectionChangedDuringRead =
                    selectionGeneration.get() != genBefore ||
                        state.activeConversationId != activeBefore ||
                        (pending != null && pendingConversationId != pending)
                if (selectionChangedDuringRead) {
                    state.copy(
                        isHydrated = true,
                        isPaired = creds != null,
                        credentials = creds,
                        profile = profile,
                        goals = goals,
                        memoryCount = memoryCount,
                        conversations = convs,
                        sessions = sessions,
                        pendingApprovals = pendingApprovals,
                        orchestratorRuns = orchestratorRuns,
                    )
                } else {
                    state.copy(
                        isHydrated = true,
                        isPaired = creds != null,
                        credentials = creds,
                        profile = profile,
                        goals = goals,
                        memoryCount = memoryCount,
                        conversations = convs,
                        activeConversationId = resolvedConvId,
                        utterances = utterances,
                        sessions = sessions,
                        pendingApprovals = pendingApprovals,
                        orchestratorRuns = orchestratorRuns,
                    )
                }
            }
        }
    }

    fun beginUnpair(): Long {
        val epoch = pairEpoch.incrementAndGet()
        selectionGeneration.incrementAndGet()
        pendingConversationId = null
        selectConversationJob?.cancel()
        selectConversationJob = null
        return epoch
    }

    fun nextPairEpoch(): Long = pairEpoch.incrementAndGet()
}
