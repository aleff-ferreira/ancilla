package com.ancilla.companion.core.security

import okhttp3.OkHttpClient
import java.net.URI
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.Base64
import java.util.concurrent.TimeUnit
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSession
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager

object PinningTlsFactory {

    /**
     * Normalizes an SPKI SHA-256 pin into lowercase 64-char hex.
     * Supports RFC 7469 Base64 (`sha256/<base64>` or raw 44-char Base64),
     * raw 64-char hex, colon-separated hex, or `sha256/`-prefixed hex.
     */
    fun normalizePinHex(raw: String): String {
        val trimmed = raw.trim()
        val payload = if (trimmed.startsWith("sha256/", ignoreCase = true)) {
            trimmed.substring(7).trim()
        } else {
            trimmed
        }
        val hexCandidate = payload.replace(":", "").lowercase()
        if (hexCandidate.length == 64 && hexCandidate.all { it in '0'..'9' || it in 'a'..'f' }) {
            return hexCandidate
        }
        val decoded = decodeBase64Sha256(payload)
        if (decoded != null) {
            return decoded.joinToString("") { "%02x".format(it) }
        }
        return hexCandidate
    }

    private fun decodeBase64Sha256(payload: String): ByteArray? {
        if (payload.isEmpty()) return null
        val compact = payload.replace(Regex("\\s+"), "")
        val decoders = listOf(Base64.getDecoder(), Base64.getUrlDecoder())
        for (decoder in decoders) {
            try {
                val bytes = decoder.decode(compact)
                if (bytes.size == 32) return bytes
            } catch (_: IllegalArgumentException) {
            }
        }
        return null
    }

    fun sha256SpkiHex(certificate: X509Certificate): String {
        val spkiDer = certificate.publicKey?.encoded
            ?: throw CertificateException("Certificate has no encoded public key")
        val digest = MessageDigest.getInstance("SHA-256").digest(spkiDer)
        return digest.joinToString("") { "%02x".format(it) }
    }

    fun sha256SpkiBase64(certificate: X509Certificate): String {
        val spkiDer = certificate.publicKey?.encoded
            ?: throw CertificateException("Certificate has no encoded public key")
        val digest = MessageDigest.getInstance("SHA-256").digest(spkiDer)
        return "sha256/${Base64.getEncoder().encodeToString(digest)}"
    }

    fun constantTimeEquals(expected: String, actual: String): Boolean {
        val a = expected.toByteArray(Charsets.US_ASCII)
        val b = actual.toByteArray(Charsets.US_ASCII)
        if (a.size != b.size || a.isEmpty()) return false
        var diff = 0
        for (i in a.indices) {
            diff = diff or (a[i].toInt() xor b[i].toInt())
        }
        return diff == 0
    }

    fun createPinnedTrustManager(expectedPinSha256Hex: String): X509TrustManager {
        val expected = normalizePinHex(expectedPinSha256Hex)
        require(expected.length == 64 && expected.all { it in '0'..'9' || it in 'a'..'f' }) {
            "Expected 64-char SHA-256 hex SPKI pin"
        }
        return object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) {
                throw CertificateException("Client certificates are not supported")
            }

            override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
                if (chain.isNullOrEmpty()) {
                    throw CertificateException("Empty server certificate chain")
                }
                val leaf = chain[0]
                leaf.checkValidity()
                val actualPin = sha256SpkiHex(leaf)
                if (!constantTimeEquals(expected, actualPin)) {
                    throw CertificateException("SPKI SHA-256 pin mismatch")
                }
            }

            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
        }
    }

    fun createLanHostnameVerifier(
        allowedHosts: Set<String>,
        expectedPinSha256Hex: String,
    ): HostnameVerifier {
        val normalizedHosts = allowedHosts.map { it.trim().lowercase() }.filter { it.isNotEmpty() }.toSet()
        val expected = normalizePinHex(expectedPinSha256Hex)
        val defaultVerifier = HttpsURLConnection.getDefaultHostnameVerifier()
        return HostnameVerifier { hostname: String, session: SSLSession ->
            if (defaultVerifier.verify(hostname, session)) {
                return@HostnameVerifier true
            }
            val host = hostname.trim().lowercase()
            if (host !in normalizedHosts) {
                return@HostnameVerifier false
            }
            val certs = try {
                session.peerCertificates
            } catch (_: Throwable) {
                return@HostnameVerifier false
            }
            val leaf = certs.firstOrNull() as? X509Certificate ?: return@HostnameVerifier false
            try {
                leaf.checkValidity()
                val actual = sha256SpkiHex(leaf)
                constantTimeEquals(expected, actual)
            } catch (_: Throwable) {
                false
            }
        }
    }

    fun systemTrustManager(): X509TrustManager {
        val tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
        tmf.init(null as KeyStore?)
        return tmf.trustManagers.filterIsInstance<X509TrustManager>().first()
    }

    fun createLanClient(
        pinSha256Hex: String?,
        lanHosts: Set<String>,
        connectTimeoutMs: Long = 3_500L,
        readTimeoutMs: Long = 30_000L,
    ): OkHttpClient {
        val builder = OkHttpClient.Builder()
            .connectTimeout(connectTimeoutMs, TimeUnit.MILLISECONDS)
            .readTimeout(readTimeoutMs, TimeUnit.MILLISECONDS)
            .writeTimeout(15_000L, TimeUnit.MILLISECONDS)

        if (!pinSha256Hex.isNullOrBlank()) {
            val tm = createPinnedTrustManager(pinSha256Hex)
            val sslContext = SSLContext.getInstance("TLS")
            sslContext.init(null, arrayOf(tm), SecureRandom())
            val socketFactory: SSLSocketFactory = sslContext.socketFactory
            builder.sslSocketFactory(socketFactory, tm)
            builder.hostnameVerifier(createLanHostnameVerifier(lanHosts, pinSha256Hex))
        }
        return builder.build()
    }

    fun createRemoteClient(
        connectTimeoutMs: Long = 10_000L,
        readTimeoutMs: Long = 60_000L,
    ): OkHttpClient {
        return OkHttpClient.Builder()
            .connectTimeout(connectTimeoutMs, TimeUnit.MILLISECONDS)
            .readTimeout(readTimeoutMs, TimeUnit.MILLISECONDS)
            .writeTimeout(30_000L, TimeUnit.MILLISECONDS)
            .build()
    }

    fun extractHost(url: String): String? {
        return try {
            URI(url).host?.trim()?.lowercase()?.ifEmpty { null }
        } catch (_: Throwable) {
            null
        }
    }
}
