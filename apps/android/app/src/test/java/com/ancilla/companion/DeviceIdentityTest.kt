package com.ancilla.companion

import com.ancilla.companion.core.voice.isPhysicalSmA556e
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DeviceIdentityTest {

    @Test
    fun acceptsRealPhysicalSmA556e() {
        assertTrue(
            isPhysicalSmA556e(
                model = "SM-A556E",
                device = "a55x",
                product = "a55xnsxx",
                fingerprint = "samsung/a55xnsxx/a55x:15/AP3A.240905.015.A2/A556EXXU6BYC1:user/release-keys",
                hardware = "s5e8845",
                supportedAbis = arrayOf("arm64-v8a"),
            ),
        )
    }

    @Test
    fun rejectsEmulatorsAndSpoofedEmulatorsAndOtherDevices() {
        assertFalse(
            isPhysicalSmA556e(
                model = "sdk_gphone64_x86_64",
                device = "emu64xa",
                product = "sdk_gphone64_x86_64",
                fingerprint = "google/sdk_gphone64_x86_64/emu64xa:15/AE3A.240806.005/12228598:userdebug/dev-keys",
                hardware = "ranchu",
                supportedAbis = arrayOf("x86_64", "arm64-v8a"),
            ),
        )
        assertFalse(
            isPhysicalSmA556e(
                model = "SM-A556E",
                device = "a55x",
                product = "a55xnsxx",
                fingerprint = "generic/a55x/emu:15/dev-keys",
                hardware = "s5e8845",
                supportedAbis = arrayOf("arm64-v8a"),
            ),
        )
        assertFalse(
            isPhysicalSmA556e(
                model = "SM-A556E",
                device = "a55x",
                product = "a55xnsxx",
                fingerprint = "samsung/a55x/a55x:15/release-keys",
                hardware = "goldfish",
                supportedAbis = arrayOf("arm64-v8a"),
            ),
        )
        assertFalse(
            isPhysicalSmA556e(
                model = "SM-A556E",
                device = "a55x",
                product = "a55xnsxx",
                fingerprint = "samsung/a55x/a55x:15/release-keys",
                hardware = "s5e8845",
                supportedAbis = arrayOf("x86_64"),
            ),
        )
        assertFalse(
            isPhysicalSmA556e(
                model = "Pixel 8",
                device = "shiba",
                product = "shiba",
                fingerprint = "google/shiba/shiba:15/AP3A/12345:user/release-keys",
                hardware = "shiba",
                supportedAbis = arrayOf("arm64-v8a"),
            ),
        )
    }
}
