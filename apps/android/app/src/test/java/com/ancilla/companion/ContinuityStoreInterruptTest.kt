package com.ancilla.companion

import com.ancilla.companion.core.assistant.VoicePromptBuilder
import com.ancilla.companion.core.data.ContinuityDatabase
import com.ancilla.companion.core.data.ContinuityStore
import org.junit.Assert.assertEquals
import org.junit.Test
import java.nio.file.Files

class ContinuityStoreInterruptTest {

    @Test
    fun markTurnInterruptedUpdatesHeardPrefixAndSyncPayload() {
        val tmpDir = Files.createTempDirectory("ancilla-interrupt-db").toFile()
        val db = ContinuityDatabase(tmpDir.resolve("continuity.db").absolutePath)
        try {
            val store = ContinuityStore(db)
            val ctid = store.queueOfflineTurn(
                deviceId = "dev-1",
                conversationId = "conv-1",
                userText = "Tell me about Project Nova.",
                assistantText = "Project Nova launches on Tuesday morning at nine.",
                source = "voice",
            )
            store.markTurnInterrupted(ctid, "Project Nova launches on")

            val utterances = store.listUtterances("conv-1")
            val assistant = utterances.last()
            assertEquals(1, assistant.interrupted)
            assertEquals("Project Nova launches on", assistant.heard)
            assertEquals(
                "Project Nova launches on [the user interrupted here]",
                VoicePromptBuilder.interruptedAssistantText(assistant.heard),
            )

            val pending = store.pendingSyncTurns("dev-1")
            assertEquals(1, pending.size)
            assertEquals(true, pending.first().interrupted)
            assertEquals("Project Nova launches on", pending.first().heard)
        } finally {
            db.close()
            tmpDir.deleteRecursively()
        }
    }
}
