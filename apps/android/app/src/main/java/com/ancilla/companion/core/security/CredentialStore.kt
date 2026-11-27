package com.ancilla.companion.core.security

import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import com.ancilla.companion.core.model.CompanionJson
import kotlinx.serialization.Serializable
import java.security.KeyStore
import java.util.concurrent.ConcurrentHashMap
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

interface SecretStorage {
    fun getString(key: String): String?
    fun putString(key: String, value: String)
    fun remove(key: String)
    fun clear()
}

class InMemorySecretStorage : SecretStorage {
    private val map = ConcurrentHashMap<String, String>()

    override fun getString(key: String): String? = map[key]
    override fun putString(key: String, value: String) {
        map[key] = value
    }
    override fun remove(key: String) {
        map.remove(key)
    }
    override fun clear() {
        map.clear()
    }
}

class AndroidKeyStoreSecretStorage(
    context: Context,
    private val keyAlias: String = DEFAULT_KEY_ALIAS,
    prefsName: String = DEFAULT_PREFS_NAME,
) : SecretStorage {

    private val prefs: SharedPreferences =
        context.applicationContext.getSharedPreferences(prefsName, Context.MODE_PRIVATE)

    @Synchronized
    override fun getString(key: String): String? {
        val encoded = prefs.getString(key, null) ?: return null
        return try {
            val payload = Base64.decode(encoded, Base64.NO_WRAP)
            if (payload.size <= GCM_IV_BYTES) return null
            val iv = payload.copyOfRange(0, GCM_IV_BYTES)
            val cipherText = payload.copyOfRange(GCM_IV_BYTES, payload.size)
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, getOrCreateSecretKey(), GCMParameterSpec(GCM_TAG_BITS, iv))
            String(cipher.doFinal(cipherText), Charsets.UTF_8)
        } catch (_: Throwable) {
            null
        }
    }

    @Synchronized
    override fun putString(key: String, value: String) {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateSecretKey())
        val iv = cipher.iv
        require(iv.size == GCM_IV_BYTES) { "Expected 12-byte GCM IV, got ${iv.size}" }
        val cipherText = cipher.doFinal(value.toByteArray(Charsets.UTF_8))
        val combined = ByteArray(iv.size + cipherText.size)
        System.arraycopy(iv, 0, combined, 0, iv.size)
        System.arraycopy(cipherText, 0, combined, iv.size, cipherText.size)
        val encoded = Base64.encodeToString(combined, Base64.NO_WRAP)
        prefs.edit().putString(key, encoded).apply()
    }

    @Synchronized
    override fun remove(key: String) {
        prefs.edit().remove(key).apply()
    }

    @Synchronized
    override fun clear() {
        prefs.edit().clear().apply()
    }

    private fun getOrCreateSecretKey(): SecretKey {
        val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        val existing = keyStore.getKey(keyAlias, null) as? SecretKey
        if (existing != null) return existing

        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        val spec = KeyGenParameterSpec.Builder(
            keyAlias,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .setRandomizedEncryptionRequired(true)
            .build()
        generator.init(spec)
        return generator.generateKey()
    }

    companion object {
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val GCM_IV_BYTES = 12
        private const val GCM_TAG_BITS = 128
        private const val DEFAULT_KEY_ALIAS = "ancilla_companion_aes256_gcm"
        private const val DEFAULT_PREFS_NAME = "ancilla_companion_secrets"
    }
}

@Serializable
data class PairedCredentials(
    val deviceId: String,
    val deviceToken: String,
    val serverId: String,
    val lanUrls: List<String> = emptyList(),
    val remoteUrl: String? = null,
    val certPinSha256: String? = null,
    val pairedAt: Long = 0L,
)

class CredentialStore(private val storage: SecretStorage) {

    fun load(): PairedCredentials? {
        val raw = storage.getString(KEY_PAIRED_CREDENTIALS) ?: return null
        return try {
            val parsed = CompanionJson.decodeFromString(PairedCredentials.serializer(), raw)
            if (parsed.deviceId.isBlank() || parsed.deviceToken.isBlank()) null else parsed
        } catch (_: Throwable) {
            null
        }
    }

    fun save(credentials: PairedCredentials) {
        val normalized = credentials.copy(
            certPinSha256 = credentials.certPinSha256?.trim()?.ifBlank { null },
            lanUrls = credentials.lanUrls.map { it.trim().trimEnd('/') }.filter { it.isNotEmpty() }.distinct(),
            remoteUrl = credentials.remoteUrl?.trim()?.trimEnd('/')?.ifBlank { null },
        )
        storage.putString(
            KEY_PAIRED_CREDENTIALS,
            CompanionJson.encodeToString(PairedCredentials.serializer(), normalized),
        )
    }

    fun updateEndpoints(
        lanUrls: List<String>,
        remoteUrl: String?,
        certPinSha256: String?,
        replaceLanUrls: Boolean = false,
    ) {
        val current = load() ?: return
        save(
            current.copy(
                lanUrls = if (replaceLanUrls || lanUrls.isNotEmpty()) lanUrls else current.lanUrls,
                remoteUrl = remoteUrl ?: current.remoteUrl,
                certPinSha256 = certPinSha256 ?: current.certPinSha256,
            ),
        )
    }

    fun clear() {
        storage.remove(KEY_PAIRED_CREDENTIALS)
    }

    fun isPaired(): Boolean = load() != null

    companion object {
        private const val KEY_PAIRED_CREDENTIALS = "paired_credentials_v1"
    }
}
