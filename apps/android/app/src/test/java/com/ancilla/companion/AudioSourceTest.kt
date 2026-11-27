package com.ancilla.companion

import com.ancilla.companion.core.voice.AudioSource
import com.ancilla.companion.core.voice.InjectableAudioSource
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AudioSourceTest {

    private class FakeAudioSource(
        override val echoCancelled: Boolean,
        override val isRecording: Boolean,
        override val isAecAvailable: Boolean,
        override val isAecActive: Boolean,
    ) : AudioSource {
        var stopped = false
        override fun start(onFrame: (ShortArray) -> Unit, onError: (String) -> Unit) = Unit
        override fun stop() {
            stopped = true
        }
        override fun release() = Unit
    }

    @Test
    fun injectableAudioSourceDelegatesAecAvailabilityUnlessOverrideActive() {
        val availableDelegate = FakeAudioSource(
            echoCancelled = true,
            isRecording = true,
            isAecAvailable = true,
            isAecActive = true,
        )
        val injectable = InjectableAudioSource(availableDelegate)

        assertTrue(injectable.isAecAvailable)
        assertTrue(injectable.isAecActive)
        assertTrue(injectable.isRecording)
        assertTrue(injectable.echoCancelled)

        injectable.setTestOverrideMode(true)
        assertTrue(availableDelegate.stopped)
        assertFalse(injectable.isAecAvailable)
        assertFalse(injectable.isAecActive)
        assertFalse(injectable.isRecording)
        assertFalse(injectable.echoCancelled)

        injectable.setTestOverrideMode(false)
        assertTrue(injectable.isAecAvailable)
    }

    @Test
    fun injectableAudioSourcePreservesUnavailableAecFromDelegate() {
        val unavailableDelegate = FakeAudioSource(
            echoCancelled = false,
            isRecording = true,
            isAecAvailable = false,
            isAecActive = false,
        )
        val injectable = InjectableAudioSource(unavailableDelegate)

        assertTrue(injectable.isRecording)
        assertFalse(injectable.isAecAvailable)
        assertFalse(injectable.isAecActive)
    }
}
