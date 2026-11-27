package com.ancilla.companion

import android.media.AudioTrack
import com.ancilla.companion.core.voice.PcmAudioPlayer
import com.ancilla.companion.core.voice.TrackSink
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

class PcmAudioPlayerTest {

    private class FakeTrackSink(
        private val onWrite: ((Int) -> Unit)? = null,
    ) : TrackSink {
        override var playState: Int = AudioTrack.PLAYSTATE_STOPPED
        override val state: Int = AudioTrack.STATE_INITIALIZED
        var headPos: Long = 0L
        var paused = false
        var flushed = false
        var released = false

        override fun play() {
            playState = AudioTrack.PLAYSTATE_PLAYING
        }

        override fun pause() {
            paused = true
            playState = AudioTrack.PLAYSTATE_PAUSED
        }

        override fun flush() {
            flushed = true
        }

        override fun release() {
            released = true
        }

        override fun setVolume(volume: Float) = Unit

        override fun write(pcm: ShortArray, offset: Int, len: Int, writeMode: Int): Int {
            onWrite?.invoke(len)
            headPos += len.toLong()
            return len
        }

        override fun playbackHeadPosition(): Long = headPos
    }

    @Test
    fun stopImmediateCancelsInFlightWriteWithoutCorruptingCounters() {
        val writeEntered = CountDownLatch(1)
        val allowWriteReturn = CountDownLatch(1)
        val sink = FakeTrackSink(
            onWrite = {
                writeEntered.countDown()
                allowWriteReturn.await(5, TimeUnit.SECONDS)
            },
        )
        val player = PcmAudioPlayer { sink }
        val gen = player.beginUtterance()
        val firstAudioFired = AtomicBoolean(false)
        val samples = ShortArray(2048) { 1000 }

        val writer = Thread {
            player.playPcm16Chunk(gen, samples, 16_000) {
                firstAudioFired.set(true)
            }
        }
        writer.start()

        assertTrue("Writer must enter write()", writeEntered.await(5, TimeUnit.SECONDS))
        player.stopImmediate()
        allowWriteReturn.countDown()
        writer.join(5_000L)

        assertFalse("Stale write must not trigger onFirstAudioWritten", firstAudioFired.get())
        assertEquals(0L, player.chunksWritten())
        assertEquals(0L, player.playedSamples())
        assertTrue(player.lastStopFlushMs() >= 0L)
        assertTrue(sink.paused && sink.flushed)
    }

    @Test
    fun chunksWrittenAndLastStopFlushMsTrackRealWrites() {
        val sink = FakeTrackSink()
        val player = PcmAudioPlayer { sink }
        val gen1 = player.beginUtterance()
        var firstAudioCount = 0
        val chunk = ShortArray(512) { 1200 }

        player.playPcm16Chunk(gen1, chunk, 16_000) { firstAudioCount++ }
        player.playPcm16Chunk(gen1, chunk, 16_000) { firstAudioCount++ }

        assertEquals(1, firstAudioCount)
        assertEquals(2L, player.chunksWritten())
        assertEquals(2L, player.totalChunksWritten())
        assertEquals(1024L, player.playedSamples())

        val playedBeforeStop = player.stopImmediate()
        assertEquals(1024L, playedBeforeStop)
        assertTrue(player.lastStopFlushMs() >= 0L)
        // chunksWritten() remains readable post-stopImmediate until beginUtterance()
        assertEquals(2L, player.chunksWritten())

        player.beginUtterance()
        assertEquals(0L, player.chunksWritten())
        assertEquals(2L, player.totalChunksWritten())
    }
}
