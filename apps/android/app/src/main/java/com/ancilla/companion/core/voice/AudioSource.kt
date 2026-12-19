package com.ancilla.companion.core.voice

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.NoiseSuppressor
import android.os.Process
import androidx.core.content.ContextCompat
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.max
import kotlin.math.min

class PreSpeechRingBuffer(
    val capacitySamples: Int = 16_000,
) {
    private val ring = ShortArray(capacitySamples)
    private var writePos = 0
    private var totalSamples = 0L

    @Synchronized
    fun push(frame: ShortArray) {
        if (frame.isEmpty()) return
        for (sample in frame) {
            ring[writePos] = sample
            writePos = (writePos + 1) % capacitySamples
            totalSamples++
        }
    }

    @Synchronized
    fun totalSamplesWritten(): Long = totalSamples

    @Synchronized
    fun readSince(startSample: Long): ShortArray {
        val end = totalSamples
        val earliest = max(0L, end - capacitySamples.toLong())
        val from = max(earliest, startSample)
        val count = (end - from).toInt()
        if (count <= 0) return ShortArray(0)
        val out = ShortArray(count)
        val offsetFromTail = (end - from).toInt()
        var readIdx = (writePos - offsetFromTail + capacitySamples) % capacitySamples
        for (i in 0 until count) {
            out[i] = ring[readIdx]
            readIdx = (readIdx + 1) % capacitySamples
        }
        return out
    }

    @Synchronized
    fun readLastMs(ms: Int, sampleRate: Int = 16_000): ShortArray {
        val wanted = (ms.toLong() * sampleRate.toLong() / 1000L).coerceAtLeast(0L)
        return readSince(totalSamples - wanted)
    }

    @Synchronized
    fun clear() {
        ring.fill(0)
        writePos = 0
        totalSamples = 0L
    }
}

interface AudioSource {
    val sampleRate: Int get() = 16_000
    val frameSamples: Int get() = 512
    val echoCancelled: Boolean
    val isRecording: Boolean get() = false
    val isAecAvailable: Boolean get() = false
    val isAecActive: Boolean get() = false
    val latestSpectrumBands: FloatArray get() = FloatArray(AudioSpectrumAnalyzer.BAND_COUNT)

    fun start(onFrame: (ShortArray) -> Unit, onError: (String) -> Unit = {})
    fun stop()
    fun release()
}

class AndroidMicAudioSource(
    private val context: Context,
) : AudioSource {
    private val running = AtomicBoolean(false)

    @Volatile
    private var workerThread: Thread? = null

    @Volatile
    private var audioRecord: AudioRecord? = null

    @Volatile
    private var aec: AcousticEchoCanceler? = null

    @Volatile
    private var ns: NoiseSuppressor? = null

    @Volatile
    override var echoCancelled: Boolean = false
        private set

    override val isRecording: Boolean
        get() {
            val rec = audioRecord ?: return false
            return running.get() && try {
                rec.recordingState == AudioRecord.RECORDSTATE_RECORDING
            } catch (_: Throwable) {
                false
            }
        }

    override val isAecAvailable: Boolean
        get() = try {
            AcousticEchoCanceler.isAvailable()
        } catch (_: Throwable) {
            false
        }

    override val isAecActive: Boolean
        get() = isRecording && echoCancelled && (
            try {
                aec?.enabled == true
            } catch (_: Throwable) {
                false
            }
            )

    override fun start(onFrame: (ShortArray) -> Unit, onError: (String) -> Unit) {
        if (!running.compareAndSet(false, true)) return

        val granted = try {
            ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
                PackageManager.PERMISSION_GRANTED
        } catch (_: Throwable) {
            false
        }
        if (!granted) {
            running.set(false)
            onError("Microphone permission (RECORD_AUDIO) is required for voice capture.")
            return
        }

        val minBuf = AudioRecord.getMinBufferSize(
            sampleRate,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
        ).coerceAtLeast(frameSamples * 2 * 4)
        val bufferBytes = max(minBuf, frameSamples * 2 * 8)

        val record = createAudioRecord(bufferBytes)
        if (record == null || record.state != AudioRecord.STATE_INITIALIZED) {
            record?.release()
            running.set(false)
            onError("Failed to initialize AudioRecord at $sampleRate Hz.")
            return
        }

        audioRecord = record
        echoCancelled = attachEffects(record.audioSessionId)

        val thread = Thread(
            {
                try {
                    Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)
                } catch (_: Throwable) {
                }
                val frame = ShortArray(frameSamples)
                try {
                    record.startRecording()
                    while (running.get()) {
                        var offset = 0
                        while (offset < frameSamples && running.get()) {
                            val read = record.read(frame, offset, frameSamples - offset)
                            if (read < 0) {
                                if (running.get()) {
                                    onError("AudioRecord read error: $read")
                                }
                                running.set(false)
                                break
                            }
                            offset += read
                        }
                        if (offset == frameSamples && running.get()) {
                            onFrame(frame.copyOf())
                        }
                    }
                } catch (t: Throwable) {
                    if (running.get()) {
                        onError(t.message ?: "Microphone capture failed")
                    }
                } finally {
                    releaseAudioObjects()
                }
            },
            "AncillaAudioRecord",
        )
        workerThread = thread
        thread.start()
    }

    override fun stop() {
        running.set(false)
        val record = audioRecord
        try {
            if (record?.recordingState == AudioRecord.RECORDSTATE_RECORDING) {
                record.stop()
            }
        } catch (_: Throwable) {
        }
        val thread = workerThread
        workerThread = null
        if (thread != null && thread !== Thread.currentThread()) {
            try {
                thread.join(500L)
            } catch (_: InterruptedException) {
            }
        }
        releaseAudioObjects()
    }

    override fun release() {
        stop()
    }

    private fun createAudioRecord(bufferBytes: Int): AudioRecord? {
        val sources = listOf(MediaRecorder.AudioSource.VOICE_COMMUNICATION, MediaRecorder.AudioSource.MIC)
        for (src in sources) {
            try {
                val rec = AudioRecord(
                    src,
                    sampleRate,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                    bufferBytes,
                )
                if (rec.state == AudioRecord.STATE_INITIALIZED) {
                    return rec
                }
                rec.release()
            } catch (_: Throwable) {
            }
        }
        return null
    }

    private fun attachEffects(sessionId: Int): Boolean {
        var aecEnabled = false
        try {
            if (AcousticEchoCanceler.isAvailable()) {
                aec = AcousticEchoCanceler.create(sessionId)?.apply {
                    enabled = true
                    aecEnabled = enabled
                }
            }
        } catch (_: Throwable) {
            aecEnabled = false
        }
        try {
            if (NoiseSuppressor.isAvailable()) {
                ns = NoiseSuppressor.create(sessionId)?.apply {
                    enabled = true
                }
            }
        } catch (_: Throwable) {
        }
        return aecEnabled
    }

    private fun releaseAudioObjects() {
        try {
            aec?.release()
        } catch (_: Throwable) {
        }
        aec = null
        try {
            ns?.release()
        } catch (_: Throwable) {
        }
        ns = null
        try {
            audioRecord?.release()
        } catch (_: Throwable) {
        }
        audioRecord = null
        echoCancelled = false
    }
}

class InjectableAudioSource(
    private val delegate: AudioSource,
) : AudioSource {
    override val sampleRate: Int get() = delegate.sampleRate
    override val frameSamples: Int get() = delegate.frameSamples
    override val echoCancelled: Boolean get() = if (overrideMode) false else delegate.echoCancelled
    override val isRecording: Boolean get() = if (overrideMode) false else delegate.isRecording
    override val isAecAvailable: Boolean get() = if (overrideMode) false else delegate.isAecAvailable
    override val isAecActive: Boolean get() = if (overrideMode) false else delegate.isAecActive
    val isTestOverrideActive: Boolean get() = overrideMode

    @Volatile
    private var overrideMode = false

    @Volatile
    private var latestBands = FloatArray(AudioSpectrumAnalyzer.BAND_COUNT)

    override val latestSpectrumBands: FloatArray
        get() = latestBands.copyOf()

    @Volatile
    private var activeCallback: ((ShortArray) -> Unit)? = null

    fun setTestOverrideMode(enabled: Boolean) {
        overrideMode = enabled
        if (enabled) {
            delegate.stop()
            latestBands = FloatArray(AudioSpectrumAnalyzer.BAND_COUNT)
        }
    }

    override fun start(onFrame: (ShortArray) -> Unit, onError: (String) -> Unit) {
        activeCallback = onFrame
        if (!overrideMode) {
            delegate.start(
                onFrame = { frame ->
                    if (!overrideMode) {
                        latestBands = AudioSpectrumAnalyzer.compute8BandFromPcm16(frame, sampleRate)
                        onFrame(frame)
                    }
                },
                onError = onError,
            )
        }
    }

    override fun stop() {
        activeCallback = null
        latestBands = FloatArray(AudioSpectrumAnalyzer.BAND_COUNT)
        delegate.stop()
    }

    override fun release() {
        activeCallback = null
        latestBands = FloatArray(AudioSpectrumAnalyzer.BAND_COUNT)
        delegate.release()
    }

    fun injectPcm16(samples: ShortArray, realtimePace: Boolean = false, frameDelayMs: Long = 32L) {
        val cb = activeCallback ?: return
        var idx = 0
        while (idx < samples.size) {
            val frame = ShortArray(frameSamples)
            val copyLen = min(frameSamples, samples.size - idx)
            samples.copyInto(frame, 0, idx, idx + copyLen)
            latestBands = AudioSpectrumAnalyzer.compute8BandFromPcm16(frame, sampleRate)
            cb(frame)
            idx += frameSamples
            if (realtimePace && frameDelayMs > 0L) {
                Thread.sleep(frameDelayMs)
            }
        }
    }

    fun injectSilenceMs(ms: Int, realtimePace: Boolean = false) {
        val count = ((ms.toLong() * sampleRate.toLong()) / 1000L).toInt().coerceAtLeast(frameSamples)
        injectPcm16(ShortArray(count), realtimePace = realtimePace)
    }
}

object WavReader {
    fun readMono16kPcm16(input: InputStream): ShortArray {
        val bytes = readAllBytes(input)
        require(bytes.size >= 44) { "WAV stream too short (${bytes.size} bytes)" }
        val buf = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
        val riff = ByteArray(4).also { buf.get(it) }
        require(String(riff) == "RIFF") { "Not a RIFF file" }
        buf.int
        val wave = ByteArray(4).also { buf.get(it) }
        require(String(wave) == "WAVE") { "Not a WAVE file" }

        var sampleRate = 16_000
        var channels = 1
        var bitsPerSample = 16
        var pcmData: ByteArray? = null

        while (buf.remaining() >= 8) {
            val chunkId = ByteArray(4).also { buf.get(it) }.let(::String)
            val chunkSize = buf.int.coerceAtLeast(0)
            if (chunkSize > buf.remaining()) break
            when (chunkId) {
                "fmt " -> {
                    val start = buf.position()
                    buf.short // audioFormat
                    channels = buf.short.toInt() and 0xFFFF
                    sampleRate = buf.int
                    buf.int // byteRate
                    buf.short // blockAlign
                    bitsPerSample = buf.short.toInt() and 0xFFFF
                    buf.position(start + chunkSize)
                }
                "data" -> {
                    pcmData = ByteArray(chunkSize)
                    buf.get(pcmData)
                }
                else -> buf.position(buf.position() + chunkSize)
            }
            if (chunkSize % 2 == 1 && buf.remaining() >= 1) {
                buf.get()
            }
        }

        val raw = pcmData ?: error("WAV contains no data chunk")
        require(bitsPerSample == 16) { "Only 16-bit PCM WAV supported (got $bitsPerSample)" }
        val sampleBuf = ByteBuffer.wrap(raw).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
        val totalFrames = sampleBuf.remaining() / channels.coerceAtLeast(1)
        val mono = ShortArray(totalFrames)
        for (i in 0 until totalFrames) {
            var acc = 0
            for (c in 0 until channels) {
                acc += sampleBuf.get().toInt()
            }
            mono[i] = (acc / channels.coerceAtLeast(1)).toShort()
        }
        if (sampleRate == 16_000) return mono
        val outLen = ((mono.size.toLong() * 16_000L) / sampleRate.toLong()).toInt().coerceAtLeast(1)
        val out = ShortArray(outLen)
        val ratio = sampleRate.toDouble() / 16_000.0
        for (i in 0 until outLen) {
            val srcPos = i * ratio
            val idx0 = srcPos.toInt().coerceIn(0, mono.lastIndex)
            val idx1 = (idx0 + 1).coerceIn(0, mono.lastIndex)
            val frac = srcPos - idx0
            out[i] = (mono[idx0] * (1.0 - frac) + mono[idx1] * frac).toInt().toShort()
        }
        return out
    }

    private fun readAllBytes(input: InputStream): ByteArray {
        val out = ByteArrayOutputStream()
        val buf = ByteArray(16 * 1024)
        while (true) {
            val n = input.read(buf)
            if (n < 0) break
            if (n > 0) out.write(buf, 0, n)
        }
        return out.toByteArray()
    }
}
