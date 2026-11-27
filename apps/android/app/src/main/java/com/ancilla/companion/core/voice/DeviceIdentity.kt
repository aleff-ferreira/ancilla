package com.ancilla.companion.core.voice

internal fun isPhysicalSmA556e(
    model: String?,
    device: String?,
    product: String?,
    fingerprint: String?,
    hardware: String?,
    supportedAbis: Array<String>,
): Boolean {
    val fp = fingerprint.orEmpty().lowercase()
    val modelLower = model.orEmpty().lowercase()
    val hw = hardware.orEmpty().lowercase()
    val abis = supportedAbis.joinToString(",").lowercase()
    val looksEmulator = fp.contains("generic") ||
        fp.contains("emulator") ||
        modelLower.contains("emulator") ||
        modelLower.contains("sdk_gphone") ||
        hw.contains("ranchu") ||
        hw.contains("goldfish") ||
        abis.contains("x86_64")
    if (looksEmulator) return false
    val combined = listOf(model.orEmpty(), device.orEmpty(), product.orEmpty()).joinToString(" ")
    return Regex("""SM[-_]?A556E|a55x""", RegexOption.IGNORE_CASE).containsMatchIn(combined)
}
