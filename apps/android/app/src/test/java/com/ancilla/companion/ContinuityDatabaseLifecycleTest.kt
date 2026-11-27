package com.ancilla.companion

import com.ancilla.companion.core.data.ContinuityDatabase
import com.ancilla.companion.core.data.ContinuityStore
import com.ancilla.companion.core.security.CredentialStore
import com.ancilla.companion.core.security.InMemorySecretStorage
import com.ancilla.companion.core.security.PairedCredentials
import com.ancilla.companion.ui.CompanionUiState
import com.ancilla.companion.ui.ConversationSelectionCoordinator
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class ContinuityDatabaseLifecycleTest {

    @Test
    fun closeIsIdempotentAndRejectsSubsequentReadsAndTransactions() {
        val db = ContinuityDatabase(":memory:")
        val store = ContinuityStore(db)
        store.ensureConversation("conv-1", title = "Lifecycle")

        db.close()
        // Second close must be a safe no-op
        db.close()

        assertThrows(IllegalStateException::class.java) {
            db.read { Unit }
        }
        assertThrows(IllegalStateException::class.java) {
            db.transaction { Unit }
        }
    }

    @Test
    fun pairEpochAdvancesMonotonicallyAcrossUnpairAndRepair() {
        val db = ContinuityDatabase(":memory:")
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        try {
            val store = ContinuityStore(db)
            val creds = CredentialStore(InMemorySecretStorage())
            creds.save(PairedCredentials("dev-1", "tok-1", "srv-1"))
            val uiState = MutableStateFlow(CompanionUiState(isPaired = true))
            val coordinator = ConversationSelectionCoordinator(
                scope = scope,
                store = store,
                credentialStore = creds,
                uiState = uiState,
            )

            assertEquals(0L, coordinator.pairEpoch.get())
            assertEquals(1L, coordinator.beginUnpair())
            assertEquals(2L, coordinator.nextPairEpoch())
            assertEquals(3L, coordinator.beginUnpair())
        } finally {
            scope.cancel()
            db.close()
        }
    }
}
