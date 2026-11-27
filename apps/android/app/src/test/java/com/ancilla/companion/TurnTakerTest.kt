package com.ancilla.companion

import com.ancilla.companion.core.voice.AgentActivity
import com.ancilla.companion.core.voice.TurnConfig
import com.ancilla.companion.core.voice.TurnEndReason
import com.ancilla.companion.core.voice.TurnEvent
import com.ancilla.companion.core.voice.TurnTaker
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TurnTakerTest {

    @Test
    fun speechOnsetAndCompleteSilenceProducesTurnEnd() {
        val tt = TurnTaker(TurnConfig(frameMs = 32L))
        var t = 0L
        val events = mutableListOf<TurnEvent>()
        repeat(6) {
            t += 32L
            events += tt.frame(t, 0.9f)
        }
        assertTrue(events.any { it is TurnEvent.SpeechStart })
        tt.transcript(t, "What is the weather today?")

        var endEvent: TurnEvent.TurnEnd? = null
        repeat(20) {
            t += 32L
            for (ev in tt.frame(t, 0.05f)) {
                if (ev is TurnEvent.TurnEnd) endEvent = ev
            }
        }
        assertEquals(TurnEndReason.COMPLETE, endEvent?.reason)
        assertEquals("What is the weather today?", endEvent?.text)
    }

    @Test
    fun midSentenceBargeInTriggersDuringSpeakingAndCapturesPreRoll() {
        val tt = TurnTaker(TurnConfig(frameMs = 32L))
        tt.setAgent(1_000L, AgentActivity.SPEAKING)

        var t = 1_000L
        val all = mutableListOf<TurnEvent>()
        // 8 frames = 256 ms (> bargeInMinMs 224 ms) with real transcript
        repeat(8) { idx ->
            t += 32L
            all += tt.frame(t, 0.85f)
            if (idx == 3) {
                all += tt.transcript(t, "actually tell me")
            }
        }
        val bargeIn = all.filterIsInstance<TurnEvent.BargeIn>().firstOrNull()
        assertTrue("Expected BargeIn event", bargeIn != null)
        assertTrue("Expected pre-roll before overlap onset", bargeIn!!.audioFromMs <= 1_000L)
        assertTrue(tt.inTurn)
    }

    @Test
    fun backchannelDuringSpeakingDoesNotInterrupt() {
        val tt = TurnTaker(TurnConfig(frameMs = 32L))
        tt.setAgent(500L, AgentActivity.SPEAKING)

        var t = 500L
        val all = mutableListOf<TurnEvent>()
        repeat(4) {
            t += 32L
            all += tt.frame(t, 0.80f)
        }
        all += tt.transcript(t, "yeah")
        assertFalse("Backchannel must not emit mid-stream while speech is active", all.any { it is TurnEvent.Backchannel })

        repeat(6) {
            t += 32L
            all += tt.frame(t, 0.05f)
        }

        assertFalse(all.any { it is TurnEvent.BargeIn })
        assertTrue(all.any { it is TurnEvent.Backchannel })
        assertFalse(tt.inTurn)
    }

    @Test
    fun interruptStartingWithBackchannelWordDoesNotDropMultiWordSpeech() {
        val tt = TurnTaker(TurnConfig(frameMs = 32L))
        tt.setAgent(2_000L, AgentActivity.SPEAKING)

        var t = 2_000L
        val midEvents = mutableListOf<TurnEvent>()
        repeat(4) {
            t += 32L
            midEvents += tt.frame(t, 0.85f)
        }
        midEvents += tt.transcript(t, "okay")
        assertFalse("Backchannel must not fire mid-stream on partial 'okay'", midEvents.any { it is TurnEvent.Backchannel })
        assertFalse("OverlapEnd must not destroy overlapStream mid-stream", midEvents.any { it is TurnEvent.OverlapEnd })

        val bargeEvents = mutableListOf<TurnEvent>()
        repeat(4) { idx ->
            t += 32L
            bargeEvents += tt.frame(t, 0.85f)
            if (idx == 1) {
                bargeEvents += tt.transcript(t, "okay please tell me what three plus four equals")
            }
        }
        assertFalse(bargeEvents.any { it is TurnEvent.Backchannel })
        assertFalse(bargeEvents.any { it is TurnEvent.OverlapEnd })
        val bargeIn = bargeEvents.filterIsInstance<TurnEvent.BargeIn>().firstOrNull()
        assertTrue("Expected prompt BargeIn for multi-word utterance starting with 'okay'", bargeIn != null)
        assertTrue("Expected audioFromMs to cover start of 'okay' with pre-roll", bargeIn!!.audioFromMs <= 800L)
        assertTrue(tt.inTurn)
    }

    @Test
    fun shortStandaloneBackchannelFollowedBySilenceEmitsBackchannel() {
        val tt = TurnTaker(TurnConfig(frameMs = 32L))
        tt.setAgent(1_000L, AgentActivity.SPEAKING)

        var t = 1_000L
        val duringSpeech = mutableListOf<TurnEvent>()
        repeat(5) {
            t += 32L
            duringSpeech += tt.frame(t, 0.82f)
        }
        duringSpeech += tt.transcript(t, "okay")
        assertFalse(duringSpeech.any { it is TurnEvent.Backchannel })
        assertFalse(duringSpeech.any { it is TurnEvent.BargeIn })

        val afterSpeech = mutableListOf<TurnEvent>()
        repeat(5) {
            t += 32L
            afterSpeech += tt.frame(t, 0.05f)
        }
        val bc = afterSpeech.filterIsInstance<TurnEvent.Backchannel>().firstOrNull()
        assertEquals("okay", bc?.text)
        assertTrue(afterSpeech.any { it is TurnEvent.OverlapEnd })
        assertFalse(afterSpeech.any { it is TurnEvent.BargeIn })
        assertFalse(tt.inTurn)
    }

    @Test
    fun bargeInWorksOnNextTurnAfterStandaloneBackchannel() {
        val tt = TurnTaker(TurnConfig(frameMs = 32L))
        tt.setAgent(1_000L, AgentActivity.SPEAKING)

        var t = 1_000L
        repeat(4) {
            t += 32L
            tt.frame(t, 0.85f)
        }
        tt.transcript(t, "okay")
        val endEvents = mutableListOf<TurnEvent>()
        repeat(5) {
            t += 32L
            endEvents += tt.frame(t, 0.05f)
        }
        assertTrue("Expected standalone backchannel to emit", endEvents.any { it is TurnEvent.Backchannel })

        // Transition immediately to next agent speaking turn without 6 quiet frames in between.
        tt.setAgent(t, AgentActivity.IDLE)
        tt.setAgent(t, AgentActivity.SPEAKING)

        val nextTurnEvents = mutableListOf<TurnEvent>()
        repeat(10) { idx ->
            t += 32L
            nextTurnEvents += tt.frame(t, 0.85f)
            if (idx == 4) {
                nextTurnEvents += tt.transcript(t, "tell me now")
            }
        }
        assertTrue(
            "Expected BargeIn on subsequent turn after prior standalone backchannel",
            nextTurnEvents.any { it is TurnEvent.BargeIn },
        )
    }

    @Test
    fun overlapHangoverPreservesLeadingSpeechAcrossBriefDips() {
        val tt = TurnTaker(TurnConfig(frameMs = 32L))
        tt.setAgent(1_000L, AgentActivity.SPEAKING)

        var t = 1_000L
        val all = mutableListOf<TurnEvent>()
        // Initial 2 frames above bargeInProb (0.62f)
        repeat(2) {
            t += 32L
            all += tt.frame(t, 0.85f)
        }
        // Brief dip (<0.35f) for 2 frames (< overlapHangoverFrames = 4), then 2 frames in sustain band [0.35f..0.50f)
        repeat(2) {
            t += 32L
            all += tt.frame(t, 0.15f)
        }
        repeat(2) {
            t += 32L
            all += tt.frame(t, 0.42f)
        }
        assertFalse("Brief dips within hangover must not emit OverlapEnd", all.any { it is TurnEvent.OverlapEnd })

        // Resume speech >= onProb (0.50f) until bargeInNoTextMs (420ms) is reached
        repeat(12) {
            t += 32L
            all += tt.frame(t, 0.85f)
        }
        val bargeIn = all.filterIsInstance<TurnEvent.BargeIn>().firstOrNull()
        assertTrue("Expected BargeIn after brief dip hangover", bargeIn != null)
        assertEquals(0L, bargeIn!!.audioFromMs)
    }

    @Test
    fun briefNoiseBlipDuringSpeakingDoesNotTriggerBargeInWithHangover() {
        val tt = TurnTaker(TurnConfig(frameMs = 32L))
        tt.setAgent(1_000L, AgentActivity.SPEAKING)

        var t = 1_000L
        val all = mutableListOf<TurnEvent>()
        repeat(2) {
            t += 32L
            all += tt.frame(t, 0.80f)
        }
        repeat(5) {
            t += 32L
            all += tt.frame(t, 0.10f)
        }
        assertFalse(all.any { it is TurnEvent.BargeIn })
        assertTrue(all.any { it is TurnEvent.OverlapEnd })
        assertFalse(tt.inTurn)
    }

    @Test
    fun connectedWsAllowsSecondTurnBargeInAfterFirstInterruption() {
        val tt = TurnTaker(TurnConfig(frameMs = 32L))
        var t = 0L

        tt.setAgent(t, AgentActivity.SPEAKING)
        val turn1Events = mutableListOf<TurnEvent>()
        repeat(15) {
            t += 32L
            turn1Events += tt.frame(t, 0.85f)
        }
        val barge1 = turn1Events.any { it is TurnEvent.BargeIn }
        assertTrue("First turn barge-in must trigger", barge1)
        assertTrue(tt.inTurn)

        // CONNECTED_WS stops feeding frames while agent becomes IDLE, then starts a 2nd reply
        tt.setAgent(t, AgentActivity.IDLE)
        tt.setAgent(t, AgentActivity.SPEAKING)
        assertFalse("setAgent(SPEAKING) must reset turn state to QUIET", tt.inTurn)

        val turn2Events = mutableListOf<TurnEvent>()
        repeat(15) {
            t += 32L
            turn2Events += tt.frame(t, 0.85f)
        }
        val barge2 = turn2Events.any { it is TurnEvent.BargeIn }
        assertTrue("Second turn barge-in must also trigger", barge2)
    }

    @Test
    fun setAgentSpeakingWhileInTrailingAllowsBargeIn() {
        val tt = TurnTaker(TurnConfig(frameMs = 32L))
        var t = 0L

        repeat(4) {
            t += 32L
            tt.frame(t, 0.85f)
        }
        assertTrue(tt.inTurn)
        t += 32L
        tt.frame(t, 0.10f) // enters Mode.TRAILING

        tt.setAgent(t, AgentActivity.SPEAKING)
        assertFalse(tt.inTurn)

        val events = mutableListOf<TurnEvent>()
        repeat(15) {
            t += 32L
            events += tt.frame(t, 0.85f)
        }
        assertTrue("BargeIn must trigger when SPEAKING begins during TRAILING", events.any { it is TurnEvent.BargeIn })
    }

    @Test
    fun agentThinkingDoesNotEmitBargeIn() {
        val tt = TurnTaker(TurnConfig(frameMs = 32L))
        tt.setAgent(500L, AgentActivity.THINKING)

        var t = 500L
        val events = mutableListOf<TurnEvent>()
        repeat(15) {
            t += 32L
            events += tt.frame(t, 0.85f)
        }
        assertFalse("THINKING must not emit BargeIn", events.any { it is TurnEvent.BargeIn })
    }
}
