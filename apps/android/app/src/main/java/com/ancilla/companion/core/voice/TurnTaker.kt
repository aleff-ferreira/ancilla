package com.ancilla.companion.core.voice

import kotlin.math.max

data class TurnConfig(
    val frameMs: Long = 32L,
    val onProb: Float = 0.50f,
    val offProb: Float = 0.35f,
    val onsetFrames: Int = 3,
    val minSpeechMs: Long = 160L,
    val preRollMs: Long = 1200L,
    val silenceCompleteMs: Long = 480L,
    val silenceUnknownMs: Long = 760L,
    val silenceIncompleteMs: Long = 1500L,
    val silenceCommandMs: Long = 380L,
    val silenceMaxMs: Long = 2400L,
    val candidateAfterMs: Long = 220L,
    val maxUtteranceMs: Long = 90_000L,
    val bargeInMinMs: Long = 224L,
    val bargeInProb: Float = 0.62f,
    val bargeInNoTextMs: Long = 420L,
    val duckAfterMs: Long = 96L,
    val backchannelMaxMs: Long = 1000L,
    val postAgentGraceMs: Long = 80L,
    val overlapHangoverFrames: Int = 4,
    val onsetHangoverFrames: Int = 2,
)

enum class AgentActivity {
    IDLE,
    THINKING,
    SPEAKING,
}

enum class TurnEndReason {
    COMPLETE,
    UNKNOWN,
    INCOMPLETE,
    COMMAND,
    MAX_SILENCE,
    MAX_LENGTH,
}

sealed class TurnEvent {
    data class SpeechStart(val t: Long, val audioFromMs: Long) : TurnEvent()
    data class SpeechResume(val t: Long) : TurnEvent()
    data class EndCandidate(val t: Long, val silenceMs: Long) : TurnEvent()
    data class TurnEnd(val t: Long, val reason: TurnEndReason, val speechMs: Long, val silenceMs: Long, val text: String) : TurnEvent()
    data class Noise(val t: Long, val speechMs: Long) : TurnEvent()
    data class Duck(val t: Long, val on: Boolean) : TurnEvent()
    data class BargeIn(val t: Long, val reason: String, val audioFromMs: Long) : TurnEvent()
    data class Backchannel(val t: Long, val text: String) : TurnEvent()
    data class OverlapStart(val t: Long, val audioFromMs: Long) : TurnEvent()
    data class OverlapEnd(val t: Long) : TurnEvent()
}

class TurnTaker(
    private val cfg: TurnConfig = TurnConfig(),
) {
    private enum class Mode { QUIET, SPEECH, TRAILING }

    private var mode = Mode.QUIET
    private var agent = AgentActivity.IDLE
    private var agentStoppedAt = Long.MIN_VALUE / 4

    private var onsetCount = 0
    private var onsetStart = 0L
    private var onsetVoicedMs = 0L
    private var onsetSilenceFrames = 0
    private var holdUntilQuiet = false
    private var quietFrames = 0

    private var speechStart = 0L
    private var voicedMs = 0L
    private var silenceMs = 0L
    private var resumeFrames = 0
    private var candidateSent = false
    private var text = ""

    private var ducked = false
    private var duckedAt = 0L
    private var overlapText = ""

    val inTurn: Boolean get() = mode != Mode.QUIET

    fun setAgent(t: Long, activity: AgentActivity): List<TurnEvent> {
        val out = ArrayList<TurnEvent>()
        if (agent == AgentActivity.SPEAKING && activity != AgentActivity.SPEAKING) {
            agentStoppedAt = t
            if (ducked) {
                ducked = false
                out.add(TurnEvent.Duck(t, false))
            }
            overlapText = ""
        }
        if (activity == AgentActivity.SPEAKING) {
            holdUntilQuiet = false
            quietFrames = 0
            if (mode != Mode.QUIET) {
                mode = Mode.QUIET
                onsetCount = 0
                onsetVoicedMs = 0L
                onsetSilenceFrames = 0
                voicedMs = 0L
                silenceMs = 0L
                resumeFrames = 0
                candidateSent = false
                text = ""
                overlapText = ""
            }
        }
        agent = activity
        return out
    }

    fun transcript(t: Long, currentText: String): List<TurnEvent> {
        if (mode == Mode.QUIET) {
            if (agent != AgentActivity.SPEAKING) return emptyList()
            overlapText = currentText
            return judgeOverlap(t)
        }
        text = currentText
        return emptyList()
    }

    fun frame(t: Long, prob: Float): List<TurnEvent> {
        val out = ArrayList<TurnEvent>()
        when (mode) {
            Mode.QUIET -> frameQuiet(t, prob, out)
            Mode.SPEECH -> {
                if (prob > cfg.offProb) {
                    voicedMs += cfg.frameMs
                    silenceMs = 0L
                } else {
                    mode = Mode.TRAILING
                    silenceMs = cfg.frameMs
                    resumeFrames = 0
                    candidateSent = false
                }
                if (t - speechStart >= cfg.maxUtteranceMs) {
                    finish(t, TurnEndReason.MAX_LENGTH, out)
                }
            }
            Mode.TRAILING -> {
                if (prob >= cfg.onProb) {
                    resumeFrames++
                    silenceMs += cfg.frameMs
                    if (resumeFrames >= 2) {
                        mode = Mode.SPEECH
                        voicedMs += resumeFrames * cfg.frameMs
                        silenceMs = 0L
                        resumeFrames = 0
                        out.add(TurnEvent.SpeechResume(t))
                        candidateSent = false
                    }
                } else {
                    resumeFrames = 0
                    silenceMs += cfg.frameMs
                    evaluateSilence(t, out)
                }
            }
        }
        return out
    }

    fun reset() {
        mode = Mode.QUIET
        agent = AgentActivity.IDLE
        onsetCount = 0
        onsetVoicedMs = 0L
        onsetSilenceFrames = 0
        holdUntilQuiet = false
        quietFrames = 0
        voicedMs = 0L
        silenceMs = 0L
        resumeFrames = 0
        candidateSent = false
        text = ""
        ducked = false
        overlapText = ""
    }

    private fun frameQuiet(t: Long, prob: Float, out: MutableList<TurnEvent>) {
        val speaking = agent == AgentActivity.SPEAKING
        val afterAgent = t - agentStoppedAt < cfg.postAgentGraceMs
        val startThreshold = if (speaking || afterAgent) cfg.bargeInProb else cfg.onProb
        val inOverlap = speaking && onsetCount > 0
        val voiced = if (onsetCount > 0) prob >= cfg.onProb else prob >= startThreshold
        if (holdUntilQuiet) {
            val holdVoiced = prob >= startThreshold
            if (holdVoiced) quietFrames = 0 else if (++quietFrames >= 6) holdUntilQuiet = false
            if (holdUntilQuiet) return
        }
        if (!voiced) {
            val sustainOnly = onsetCount > 0 && prob >= cfg.offProb
            if (sustainOnly) {
                onsetSilenceFrames = 0
                if (speaking) out.addAll(judgeOverlap(t))
                return
            }
            if (inOverlap) {
                onsetSilenceFrames++
                if (onsetSilenceFrames <= cfg.overlapHangoverFrames) {
                    return
                }
                val trimmed = overlapText.trim()
                if (trimmed.isNotEmpty() && isBackchannel(trimmed) && onsetVoicedMs < cfg.backchannelMaxMs) {
                    out.add(TurnEvent.Backchannel(t, trimmed))
                    holdUntilQuiet = true
                    quietFrames = 0
                    if (ducked) {
                        ducked = false
                        out.add(TurnEvent.Duck(t, false))
                    }
                }
                out.add(TurnEvent.OverlapEnd(t))
                onsetCount = 0
                onsetVoicedMs = 0L
                onsetSilenceFrames = 0
                overlapText = ""
                if (ducked && t - duckedAt > 400L) {
                    ducked = false
                    out.add(TurnEvent.Duck(t, false))
                }
                return
            }
            if (!speaking && onsetCount >= cfg.onsetFrames && onsetVoicedMs >= cfg.minSpeechMs) {
                if (afterAgent) return
                beginSpeech(t, out)
                mode = Mode.TRAILING
                silenceMs = cfg.frameMs
                resumeFrames = 0
                candidateSent = false
                return
            }
            if (!speaking && onsetCount > 0) {
                onsetSilenceFrames++
                if (onsetSilenceFrames <= cfg.onsetHangoverFrames) {
                    return
                }
            }
            onsetCount = 0
            onsetVoicedMs = 0L
            onsetSilenceFrames = 0
            if (ducked && t - duckedAt > 400L) {
                ducked = false
                out.add(TurnEvent.Duck(t, false))
                overlapText = ""
            }
            return
        }
        onsetSilenceFrames = 0
        if (onsetCount == 0) {
            onsetStart = t - cfg.frameMs
            if (speaking) {
                out.add(TurnEvent.OverlapStart(t, max(0L, onsetStart - cfg.preRollMs)))
            }
        }
        onsetCount++
        onsetVoicedMs += cfg.frameMs
        if (speaking) {
            if (onsetCount >= cfg.onsetFrames && !ducked && t - onsetStart >= cfg.duckAfterMs) {
                ducked = true
                duckedAt = t
                out.add(TurnEvent.Duck(t, true))
            }
            out.addAll(judgeOverlap(t))
            return
        }
        if (afterAgent) return
        if (onsetCount >= cfg.onsetFrames) beginSpeech(t, out)
    }

    private fun judgeOverlap(t: Long): List<TurnEvent> {
        if (mode != Mode.QUIET || agent != AgentActivity.SPEAKING || onsetCount == 0) return emptyList()
        val out = ArrayList<TurnEvent>()
        val sustained = onsetVoicedMs
        val trimmed = overlapText.trim()
        if (trimmed.isNotEmpty() && isStopIntent(trimmed)) {
            interrupt(t, "keyword", out)
            return out
        }
        if (trimmed.isNotEmpty() && sustained >= cfg.bargeInMinMs && (!isBackchannel(trimmed) || sustained >= cfg.backchannelMaxMs)) {
            interrupt(t, "speech", out)
            return out
        }
        if (trimmed.isEmpty() && sustained >= cfg.bargeInNoTextMs) {
            interrupt(t, "speech", out)
            return out
        }
        return out
    }

    private fun interrupt(t: Long, reason: String, out: MutableList<TurnEvent>) {
        val from = max(0L, onsetStart - cfg.preRollMs)
        agent = AgentActivity.IDLE
        agentStoppedAt = t
        ducked = false
        out.add(TurnEvent.BargeIn(t, reason, from))
        beginSpeech(t, out, interrupted = true)
    }

    private fun beginSpeech(t: Long, out: MutableList<TurnEvent>, interrupted: Boolean = false) {
        mode = Mode.SPEECH
        speechStart = onsetStart
        voicedMs = onsetVoicedMs
        silenceMs = 0L
        candidateSent = false
        text = if (interrupted) overlapText else ""
        onsetCount = 0
        onsetVoicedMs = 0L
        onsetSilenceFrames = 0
        overlapText = ""
        out.add(TurnEvent.SpeechStart(t, max(0L, speechStart - cfg.preRollMs)))
    }

    private fun evaluateSilence(t: Long, out: MutableList<TurnEvent>) {
        val verdict = readCompleteness(text)
        val (need, reason) = when {
            verdict.command -> cfg.silenceCommandMs to TurnEndReason.COMMAND
            verdict.verdict == Completeness.COMPLETE -> cfg.silenceCompleteMs to TurnEndReason.COMPLETE
            verdict.verdict == Completeness.INCOMPLETE -> cfg.silenceIncompleteMs to TurnEndReason.INCOMPLETE
            else -> cfg.silenceUnknownMs to TurnEndReason.UNKNOWN
        }
        if (!candidateSent && verdict.verdict == Completeness.COMPLETE && silenceMs >= cfg.candidateAfterMs && silenceMs < need) {
            candidateSent = true
            out.add(TurnEvent.EndCandidate(t, silenceMs))
        }
        if (silenceMs >= need) {
            finish(t, reason, out)
        } else if (silenceMs >= cfg.silenceMaxMs) {
            finish(t, TurnEndReason.MAX_SILENCE, out)
        }
    }

    private fun finish(t: Long, reason: TurnEndReason, out: MutableList<TurnEvent>) {
        val speechMs = voicedMs
        mode = Mode.QUIET
        onsetCount = 0
        onsetVoicedMs = 0L
        onsetSilenceFrames = 0
        if (speechMs < cfg.minSpeechMs && reason != TurnEndReason.MAX_LENGTH) {
            out.add(TurnEvent.Noise(t, speechMs))
            text = ""
            return
        }
        out.add(TurnEvent.TurnEnd(t, reason, speechMs, silenceMs, text))
        text = ""
    }

    companion object {
        enum class Completeness { COMPLETE, INCOMPLETE, UNKNOWN }
        data class CompletenessReading(val verdict: Completeness, val command: Boolean)

        private val BACKCHANNELS = setOf(
            "yeah", "yes", "yep", "yup", "ok", "okay", "uh-huh", "uh huh", "mm-hm", "mm hm", "mhm",
            "mmhm", "mm", "hmm", "right", "sure", "got it", "i see", "cool", "nice", "wow", "alright",
            "all right", "gotcha", "true", "exactly",
            "sim", "tá", "ta", "aham", "uhum", "certo", "entendi", "legal", "beleza", "claro",
            "sí", "ajá", "aja", "vale", "entiendo", "dale", "exacto", "bueno",
        )

        private val STOP_PHRASES = listOf(
            "stop", "wait", "hold on", "hang on", "one second", "one sec", "pause", "cancel that",
            "never mind", "nevermind", "be quiet", "enough", "that's enough", "hold up", "excuse me",
            "pare", "para", "espera", "espere", "calma", "peraí", "cancela", "chega", "silêncio",
            "detente", "aguarda", "basta", "silencio",
        )

        private val COMMAND_WORDS = setOf(
            "stop", "yes", "no", "yeah", "nope", "cancel", "pause", "resume", "continue", "go",
            "next", "back", "repeat", "louder", "quieter", "mute", "sim", "não", "nao", "pare",
        )

        private val CONTINUATION = setOf(
            "and", "but", "or", "so", "because", "if", "when", "while", "that", "which", "who",
            "with", "without", "to", "of", "the", "a", "an", "my", "your", "for", "in", "on", "at",
            "about", "from", "by", "as", "is", "are", "was", "were", "be", "have", "has", "will",
            "would", "can", "could", "should", "not", "into", "onto", "over", "under",
        )

        private val SOUND_FILLERS = setOf("uh", "um", "umm", "uhh", "er", "erm", "hmm", "hm", "mm", "ah")
        private val WORD_FILLERS = setOf("like", "well", "so", "tipo", "então", "entao", "pues", "bueno")
        private val QUESTION_HEADS = setOf("what", "whats", "what's", "where", "when", "who", "how", "which", "why")
        private val AUX_HEADS = setOf("are", "is", "do", "does", "did", "can", "could", "will", "would", "should", "have", "has")

        private fun normalise(text: String): String =
            text.lowercase().replace(Regex("""[.,!?;:\u2026"]+"""), " ").replace(Regex("""\s+"""), " ").trim()

        fun isBackchannel(text: String): Boolean {
            val cleaned = normalise(text)
            if (cleaned.isEmpty()) return false
            val words = cleaned.split(' ')
            if (words.size > 3) return false
            return cleaned in BACKCHANNELS || words.all { it in BACKCHANNELS }
        }

        fun isStopIntent(text: String): Boolean {
            val cleaned = normalise(text)
            if (cleaned.isEmpty()) return false
            val padded = " $cleaned "
            val count = cleaned.split(' ').size
            return STOP_PHRASES.any { phrase ->
                padded.contains(" $phrase ") && count <= phrase.split(' ').size + 4
            }
        }

        fun readCompleteness(text: String): CompletenessReading {
            val raw = text.trim()
            if (raw.isEmpty()) return CompletenessReading(Completeness.UNKNOWN, command = false)
            val words = VoiceText.wordsOf(raw)
            val last = words.lastOrNull().orEmpty()
            if (words.size in 1..2 && words.all { it in COMMAND_WORDS }) {
                return CompletenessReading(Completeness.COMPLETE, command = true)
            }
            if (Regex("""(\.\.\.|\u2026|,|;|:|—)\s*$""").containsMatchIn(raw)) {
                return CompletenessReading(Completeness.INCOMPLETE, command = false)
            }
            if (last in SOUND_FILLERS) {
                return CompletenessReading(Completeness.INCOMPLETE, command = false)
            }
            if (Regex("""[.!?]["')\]]*\s*$""").containsMatchIn(raw)) {
                return CompletenessReading(Completeness.COMPLETE, command = false)
            }
            if (last in WORD_FILLERS || last in CONTINUATION) {
                return CompletenessReading(Completeness.INCOMPLETE, command = false)
            }
            if (words.size <= 1) return CompletenessReading(Completeness.UNKNOWN, command = false)
            if (words.size >= 2 && words.first() in QUESTION_HEADS) {
                return CompletenessReading(Completeness.COMPLETE, command = false)
            }
            if (words.size >= 3 && words.first() in AUX_HEADS) {
                return CompletenessReading(Completeness.COMPLETE, command = false)
            }
            return CompletenessReading(Completeness.UNKNOWN, command = false)
        }
    }
}
