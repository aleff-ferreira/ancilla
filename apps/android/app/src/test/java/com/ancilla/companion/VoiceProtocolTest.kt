package com.ancilla.companion

import com.ancilla.companion.core.model.VoiceProtocol
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class VoiceProtocolTest {

    @Test
    fun `audio in binary frame round trips and validates header`() {
        val pcm = shortArrayOf(0, 1234, -1234, Short.MAX_VALUE, Short.MIN_VALUE)
        val encoded = VoiceProtocol.encodeAudioIn(pcm)
        assertEquals(VoiceProtocol.AUDIO_IN, encoded[0])
        assertEquals(1 + pcm.size * 2, encoded.size)
        val decoded = VoiceProtocol.parseAudioIn(encoded)
        assertNotNull(decoded)
        assertArrayEquals(pcm, decoded)

        assertNull(VoiceProtocol.parseAudioIn(byteArrayOf(0x02, 0x00, 0x00)))
        assertNull(VoiceProtocol.parseAudioIn(byteArrayOf(0x01, 0x00)))
    }

    @Test
    fun `audio out u32le header and pcm16 decode cleanly`() {
        val pcm = shortArrayOf(500, -500, 1024)
        val frame = VoiceProtocol.encodeAudioOut(
            utterance = 42L,
            chunk = 7L,
            firstSample = 32_768L,
            pcm = pcm,
        )
        assertEquals(VoiceProtocol.AUDIO_OUT, frame[0])
        // little-endian utterance = 42
        assertEquals(42.toByte(), frame[1])
        assertEquals(0.toByte(), frame[2])
        // little-endian firstSample = 32768 (0x00008000)
        assertEquals(0x00.toByte(), frame[9])
        assertEquals(0x80.toByte(), frame[10])

        val decoded = VoiceProtocol.decodeAudioOut(frame)
        assertNotNull(decoded)
        assertEquals(42L, decoded!!.utterance)
        assertEquals(7L, decoded.chunk)
        assertEquals(32_768L, decoded.firstSample)
        assertArrayEquals(pcm, decoded.pcm)
    }

    @Test
    fun `client hello with handoff serializes and server messages parse`() {
        val helloJson = VoiceProtocol.serializeClientMessage(
            VoiceProtocol.ClientMessage.Hello(
                mode = VoiceProtocol.CallMode.HANDS_FREE,
                thread = "conv-1",
                deviceId = "dev-android-1",
                handoff = VoiceProtocol.HandoffMode.TRANSFER,
            ),
        )
        assertTrue(helloJson.contains("\"type\":\"hello\""))
        assertTrue(helloJson.contains("\"deviceId\":\"dev-android-1\""))
        assertTrue(helloJson.contains("\"handoff\":\"transfer\""))

        val ready = VoiceProtocol.parseServerMessage(
            """{"type":"ready","session":"s1","sampleRate":24000,"engine":"kokoro","voice":"af_heart","lang":"en","resumed":true}""",
        ) as VoiceProtocol.ServerMessage.Ready
        assertEquals("s1", ready.session)
        assertEquals(24_000, ready.sampleRate)
        assertTrue(ready.resumed)

        val approval = VoiceProtocol.parseServerMessage(
            """{"type":"approval","request":{"id":"ap1","kind":"write","title":"Edit file","detail":"app.kt","allowLabel":"Allow","denyLabel":"Deny"}}""",
        ) as VoiceProtocol.ServerMessage.Approval
        assertEquals("ap1", approval.request?.id)

        val clearApproval = VoiceProtocol.parseServerMessage("""{"type":"approval","request":null}""")
            as VoiceProtocol.ServerMessage.Approval
        assertNull(clearApproval.request)

        assertNull(VoiceProtocol.parseServerMessage("not-json"))
    }
}
