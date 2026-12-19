package com.ancilla.companion.core.voice

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

internal interface TrackSink {
    val playState: Int
    val state: Int
    fun play()
    fun pause()
    fun flush()
    fun release()
    fun setVolume(volume: Float)
    fun write(pcm: ShortArray, offset: Int, len: Int, writeMode: Int): Int
    fun playbackHeadPosition(): Long
}

private class AndroidTrackSink(
    private val track: AudioTrack,
) : TrackSink {
    override val playState: Int get() = track.playState
    override val state: Int get() = track.state
    override fun play() = track.play()
    override fun pause() = track.pause()
    override fun flush() = track.flush()
    override fun release() = track.release()
    override fun setVolume(volume: Float) {
        track.setVolume(volume)
    }

    override fun write(pcm: ShortArray, offset: Int, len: Int, writeMode: Int): Int =
        track.write(pcm, offset, len, writeMode)

    override fun playbackHeadPosition(): Long =
        track.playbackHeadPosition.toLong() and 0xFFFFFFFFL
}

class PcmAudioPlayer internal constructor(
    private val sinkFactory: (Int) -> TrackSink?,
) {
    constructor() : this(::createAndroidTrackSink)

    private val lock = Any()
    private val generation = AtomicLong(0L)

    @Volatile
    private var track: TrackSink? = null

    @Volatile
    private var currentSampleRate: Int = 0

    @Volatile
    private var writtenSamples: Long = 0L

    @Volatile
    private var utteranceChunksWritten: Long = 0L

    @Volatile
    private var cumulativeChunksWritten: Long = 0L

    @Volatile
    private var lastFlushDurationMs: Long = -1L

    @Volatile
    private var firstWriteAtMs: Long = 0L

    @Volatile
    private var headBaselineSamples: Long = 0L

    @Volatile
    private var ducked: Boolean = false

    @Volatile
    private var latestBands: FloatArray = FloatArray(AudioSpectrumAnalyzer.BAND_COUNT)

    @Volatile
    private var spectrumListener: ((rms: Float, bands: FloatArray) -> Unit)? = null

    fun setSpectrumListener(listener: ((rms: Float, bands: FloatArray) -> Unit)?) {
        spectrumListener = listener
    }

    fun currentSpectrumBands(): FloatArray = latestBands.copyOf()

    fun currentGeneration(): Long = generation.get()

    fun chunksWritten(): Long = utteranceChunksWritten

    fun totalChunksWritten(): Long = cumulativeChunksWritten

    fun lastStopFlushMs(): Long = lastFlushDurationMs

    fun beginUtterance(): Long {
        synchronized(lock) {
            val gen = generation.incrementAndGet()
            stopLocked()
            headBaselineSamples = rawHeadSamplesLocked()
            writtenSamples = 0L
            utteranceChunksWritten = 0L
            firstWriteAtMs = 0L
            ducked = false
            resetSpectrumLocked()
            return gen
        }
    }

    fun setDucking(duck: Boolean) {
        synchronized(lock) {
            ducked = duck
            try {
                track?.setVolume(if (duck) 0.25f else 1.0f)
            } catch (_: Throwable) {
            }
        }
    }

    fun playFloatChunk(
        generationId: Long,
        samples: FloatArray,
        sampleRate: Int,
        onFirstAudioWritten: (() -> Unit)? = null,
    ): Int {
        if (samples.isEmpty()) return 0
        val pcm16 = ShortArray(samples.size) { i ->
            val clamped = samples[i].coerceIn(-1.0f, 1.0f)
            (clamped * 32767.0f).toInt().toShort()
        }
        return playPcm16Chunk(generationId, pcm16, sampleRate, onFirstAudioWritten)
    }

    fun playPcm16Chunk(
        generationId: Long,
        pcm16: ShortArray,
        sampleRate: Int,
        onFirstAudioWritten: (() -> Unit)? = null,
    ): Int {
        if (pcm16.isEmpty() || generation.get() != generationId) return 0
        val audioTrack = synchronized(lock) {
            if (generation.get() != generationId) return 0
            ensureTrackLocked(sampleRate)
        } ?: return 0

        var offset = 0
        var totalWritten = 0
        val step = 1024
        while (offset < pcm16.size && generation.get() == generationId) {
            val len = min(step, pcm16.size - offset)
            val written = try {
                audioTrack.write(pcm16, offset, len, AudioTrack.WRITE_BLOCKING)
            } catch (_: Throwable) {
                return totalWritten
            }
            if (written <= 0) break
            var stale = false
            synchronized(lock) {
                if (generation.get() != generationId) {
                    stale = true
                } else {
                    if (firstWriteAtMs == 0L && hasAudibleEnergy(pcm16, offset, written)) {
                        firstWriteAtMs = System.currentTimeMillis()
                        onFirstAudioWritten?.invoke()
                    } else if (firstWriteAtMs == 0L && writtenSamples == 0L) {
                        firstWriteAtMs = System.currentTimeMillis()
                        onFirstAudioWritten?.invoke()
                    }
                    writtenSamples += written.toLong()
                    utteranceChunksWritten += 1L
                    cumulativeChunksWritten += 1L
                }
            }
            if (stale) break
            emitPlaybackSpectrum(pcm16, offset, written, sampleRate)
            totalWritten += written
            offset += written
        }
        return totalWritten
    }

    fun drainAndWait(generationId: Long, timeoutMs: Long = 8000L) {
        val sr: Int
        val targetSamples: Long
        synchronized(lock) {
            if (generation.get() != generationId) return
            sr = currentSampleRate
            targetSamples = writtenSamples
        }
        if (sr <= 0 || targetSamples <= 0L) return
        val deadline = System.currentTimeMillis() + timeoutMs
        while (generation.get() == generationId && System.currentTimeMillis() < deadline) {
            val played = playedSamples()
            if (played >= targetSamples - (sr / 40L)) break
            val remainingSamples = (targetSamples - played).coerceAtLeast(0L)
            val sleepMs = ((remainingSamples * 1000L) / sr.toLong()).coerceIn(12L, 80L)
            try {
                Thread.sleep(sleepMs)
            } catch (_: InterruptedException) {
                break
            }
        }
    }

    fun playedSamples(): Long = synchronized(lock) {
        playedSamplesLocked()
    }

    fun stopImmediate(): Long = synchronized(lock) {
        generation.incrementAndGet()
        val played = playedSamplesLocked()
        val hadTrack = track != null
        val t0 = System.nanoTime()
        stopLocked()
        val elapsedMs = ((System.nanoTime() - t0) / 1_000_000L).coerceAtLeast(0L)
        if (hadTrack) {
            lastFlushDurationMs = elapsedMs
        }
        writtenSamples = 0L
        firstWriteAtMs = 0L
        ducked = false
        resetSpectrumLocked()
        played
    }

    fun release() {
        synchronized(lock) {
            generation.incrementAndGet()
            try {
                track?.pause()
                track?.flush()
                track?.release()
            } catch (_: Throwable) {
            }
            track = null
            currentSampleRate = 0
            writtenSamples = 0L
            utteranceChunksWritten = 0L
            firstWriteAtMs = 0L
            resetSpectrumLocked()
        }
    }

    private fun ensureTrackLocked(sampleRate: Int): TrackSink? {
        val existing = track
        if (existing != null && currentSampleRate == sampleRate && existing.state == AudioTrack.STATE_INITIALIZED) {
            if (existing.playState != AudioTrack.PLAYSTATE_PLAYING) {
                try {
                    existing.setVolume(if (ducked) 0.25f else 1.0f)
                    existing.play()
                } catch (_: Throwable) {
                }
            }
            return existing
        }
        try {
            existing?.release()
        } catch (_: Throwable) {
        }
        track = null
        currentSampleRate = 0

        val newTrack = sinkFactory(sampleRate) ?: return null
        if (newTrack.state != AudioTrack.STATE_INITIALIZED) {
            newTrack.release()
            return null
        }
        newTrack.setVolume(if (ducked) 0.25f else 1.0f)
        newTrack.play()
        track = newTrack
        currentSampleRate = sampleRate
        return newTrack
    }

    private fun stopLocked() {
        val t = track ?: return
        try {
            t.pause()
            t.flush()
        } catch (_: Throwable) {
        }
    }

    private fun rawHeadSamplesLocked(): Long {
        val t = track ?: return 0L
        return try {
            t.playbackHeadPosition()
        } catch (_: Throwable) {
            0L
        }
    }

    private fun playedSamplesLocked(): Long {
        if (track == null) return 0L
        val rawHead = rawHeadSamplesLocked()
        val delta = (rawHead - headBaselineSamples).coerceAtLeast(0L)
        if (delta > 0L) {
            return delta.coerceAtMost(writtenSamples)
        }
        val startedAt = firstWriteAtMs
        val sr = currentSampleRate
        if (startedAt > 0L && sr > 0) {
            val elapsedMs = (System.currentTimeMillis() - startedAt - 40L).coerceAtLeast(0L)
            val est = (elapsedMs * sr.toLong()) / 1000L
            return est.coerceAtMost(writtenSamples)
        }
        return 0L
    }

    private fun hasAudibleEnergy(pcm: ShortArray, offset: Int, count: Int): Boolean {
        val end = min(pcm.size, offset + count)
        for (i in offset until end) {
            val v = pcm[i].toInt()
            if (v > 64 || v < -64) return true
        }
        return false
    }

    private fun emitPlaybackSpectrum(pcm: ShortArray, offset: Int, count: Int, sampleRate: Int) {
        if (count <= 0 || sampleRate <= 0) return
        val end = min(pcm.size, offset + count)
        val len = end - offset
        if (len <= 0) return
        var sumSq = 0.0
        for (i in offset until end) {
            val s = pcm[i] / 32768.0
            sumSq += s * s
        }
        val rms = sqrt(sumSq / len).toFloat().coerceIn(0f, 1f)
        val bands = if (rms < 0.0005f) {
            FloatArray(AudioSpectrumAnalyzer.BAND_COUNT)
        } else {
            AudioSpectrumAnalyzer.compute8BandFromPcm16(pcm, sampleRate, offset, len)
        }
        latestBands = bands
        spectrumListener?.invoke(rms, bands)
    }

    private fun resetSpectrumLocked() {
        val zeros = FloatArray(AudioSpectrumAnalyzer.BAND_COUNT)
        latestBands = zeros
        spectrumListener?.invoke(0f, zeros)
    }

    companion object {
        private fun createAndroidTrackSink(sampleRate: Int): TrackSink? {
            val minBuf = AudioTrack.getMinBufferSize(
                sampleRate,
                AudioFormat.CHANNEL_OUT_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
            ).coerceAtLeast(sampleRate / 5 * 2)
            val bufferBytes = max(minBuf, sampleRate / 4 * 2)

            val newTrack = try {
                AudioTrack.Builder()
                    .setAudioAttributes(
                        AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                            .build(),
                    )
                    .setAudioFormat(
                        AudioFormat.Builder()
                            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                            .setSampleRate(sampleRate)
                            .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                            .build(),
                    )
                    .setBufferSizeInBytes(bufferBytes)
                    .setTransferMode(AudioTrack.MODE_STREAM)
                    .build()
            } catch (_: Throwable) {
                null
            } ?: return null
            return AndroidTrackSink(newTrack)
        }
    }
}
