package com.ancilla.companion

import com.ancilla.companion.core.data.ContinuityDatabase
import com.ancilla.companion.core.data.ContinuityStore
import com.ancilla.companion.core.security.CredentialStore
import com.ancilla.companion.core.security.InMemorySecretStorage
import com.ancilla.companion.core.security.PairedCredentials
import com.ancilla.companion.ui.CompanionTab
import com.ancilla.companion.ui.CompanionUiState
import com.ancilla.companion.ui.ConversationSelectionCoordinator
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class ConversationSelectionRaceTest {

    private lateinit var db: ContinuityDatabase
    private lateinit var store: ContinuityStore
    private lateinit var credentialStore: CredentialStore
    private lateinit var scope: CoroutineScope

    @Before
    fun setUp() {
        db = ContinuityDatabase(":memory:")
        store = ContinuityStore(db)
        credentialStore = CredentialStore(InMemorySecretStorage())
        credentialStore.save(
            PairedCredentials(
                deviceId = "dev-race",
                deviceToken = "tok-race",
                serverId = "srv-race",
            ),
        )
        scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    }

    @After
    fun tearDown() {
        scope.cancel()
        db.close()
    }

    @Test
    fun `selectConversation updates activeConversationId synchronously while refreshFromStore is blocked`() = runBlocking {
        store.ensureConversation("existing-thread", title = "Existing")
        val uiState = MutableStateFlow(CompanionUiState())
        val refreshEntered = CompletableDeferred<Unit>()
        val releaseRefresh = CompletableDeferred<Unit>()
        val coordinator = ConversationSelectionCoordinator(
            scope = scope,
            store = store,
            credentialStore = credentialStore,
            uiState = uiState,
            ioDispatcher = Dispatchers.IO,
            beforeRefreshReadHook = {
                refreshEntered.complete(Unit)
                releaseRefresh.await()
            },
        )

        val refreshJob = scope.launch { coordinator.refreshFromStore() }
        refreshEntered.await()

        val selectJob = coordinator.selectConversation("new-thread-sync")
        assertEquals("new-thread-sync", uiState.value.activeConversationId)
        assertEquals(CompanionTab.CALL, uiState.value.activeTab)

        releaseRefresh.complete(Unit)
        refreshJob.join()
        selectJob.join()

        assertEquals("new-thread-sync", uiState.value.activeConversationId)
        assertTrue(store.listConversations().any { it.id == "new-thread-sync" })
    }

    @Test
    fun `stale refreshFromStore snapshot never reverts pending or newly selected activeConversationId`() = runBlocking {
        store.ensureConversation("old-thread", title = "Old")
        store.queueOfflineTurn("dev-race", "old-thread", "hi", "hello")
        val uiState = MutableStateFlow(CompanionUiState(activeConversationId = "old-thread"))

        val refreshEntered = CompletableDeferred<Unit>()
        val releaseRefresh = CompletableDeferred<Unit>()
        var blockNext = true
        val coordinator = ConversationSelectionCoordinator(
            scope = scope,
            store = store,
            credentialStore = credentialStore,
            uiState = uiState,
            ioDispatcher = Dispatchers.IO,
            beforeRefreshReadHook = {
                if (blockNext) {
                    blockNext = false
                    refreshEntered.complete(Unit)
                    releaseRefresh.await()
                }
            },
        )

        // Start refreshFromStore: it snapshots listConversations() == ["old-thread"] then pauses.
        val refreshJob = scope.launch { coordinator.refreshFromStore() }
        refreshEntered.await()

        // User selects a brand new thread while refreshFromStore holds the stale conversation list.
        val selectJob = coordinator.selectConversation("selected-during-refresh")
        selectJob.join()
        assertEquals("selected-during-refresh", uiState.value.activeConversationId)

        // Now let the stale refreshFromStore finish its _uiState.update: it must NOT revert to "old-thread".
        releaseRefresh.complete(Unit)
        refreshJob.join()

        assertEquals("selected-during-refresh", uiState.value.activeConversationId)
    }

    @Test
    fun `rapid A then B selection always settles on B`() = runBlocking {
        store.ensureConversation("thread-A", title = "A")
        store.queueOfflineTurn("dev-race", "thread-A", "Q-A", "Ans-A")
        store.ensureConversation("thread-B", title = "B")
        store.queueOfflineTurn("dev-race", "thread-B", "Q-B", "Ans-B")

        val uiState = MutableStateFlow(CompanionUiState())
        val coordinator = ConversationSelectionCoordinator(
            scope = scope,
            store = store,
            credentialStore = credentialStore,
            uiState = uiState,
            ioDispatcher = Dispatchers.IO,
        )

        coordinator.selectConversation("thread-A")
        val jobB = coordinator.selectConversation("thread-B")
        assertEquals("thread-B", uiState.value.activeConversationId)

        jobB.join()
        delay(50L)

        assertEquals("thread-B", uiState.value.activeConversationId)
        assertEquals(listOf("Q-B", "Ans-B"), uiState.value.utterances.map { it.text })
    }

    @Test
    fun `beginUnpair bumps epoch and generation and blocks stale select or refresh`() = runBlocking {
        val uiState = MutableStateFlow(CompanionUiState(isPaired = true, activeConversationId = "thread-live"))
        val refreshEntered = CompletableDeferred<Unit>()
        val releaseRefresh = CompletableDeferred<Unit>()
        val coordinator = ConversationSelectionCoordinator(
            scope = scope,
            store = store,
            credentialStore = credentialStore,
            uiState = uiState,
            ioDispatcher = Dispatchers.IO,
            beforeRefreshReadHook = {
                refreshEntered.complete(Unit)
                releaseRefresh.await()
            },
        )

        val refreshJob = scope.launch { coordinator.refreshFromStore() }
        refreshEntered.await()

        val epoch1 = coordinator.beginUnpair()
        uiState.value = CompanionUiState(isPaired = false, activeConversationId = "default")
        assertNull(coordinator.pendingConversationId)
        assertEquals(1L, epoch1)

        releaseRefresh.complete(Unit)
        refreshJob.join()

        assertEquals("default", uiState.value.activeConversationId)
        assertFalse(coordinator.selectConversationJob?.isActive == true)
    }

    @Test
    fun `refreshFromStore never reverts unpaired state back to paired when unpair overlaps read`() = runBlocking {
        val uiState = MutableStateFlow(
            CompanionUiState(
                isPaired = true,
                credentials = credentialStore.load(),
                activeConversationId = "default",
            ),
        )
        val refreshEntered = CompletableDeferred<Unit>()
        val releaseRefresh = CompletableDeferred<Unit>()
        val coordinator = ConversationSelectionCoordinator(
            scope = scope,
            store = store,
            credentialStore = credentialStore,
            uiState = uiState,
            ioDispatcher = Dispatchers.IO,
            beforeRefreshReadHook = {
                refreshEntered.complete(Unit)
                releaseRefresh.await()
            },
        )

        val refreshJob = scope.launch { coordinator.refreshFromStore() }
        refreshEntered.await()

        // Simulate unpair() occurring while refreshFromStore() is suspended mid-read
        coordinator.beginUnpair()
        credentialStore.clear()
        uiState.value = CompanionUiState(isHydrated = true, isPaired = false, credentials = null, activeConversationId = "default")

        releaseRefresh.complete(Unit)
        refreshJob.join()

        assertFalse("Stale refreshFromStore must never revert isPaired back to true", uiState.value.isPaired)
        assertNull("Stale refreshFromStore must never restore cleared credentials", uiState.value.credentials)
    }
}
