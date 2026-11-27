package com.ancilla.companion

import com.ancilla.companion.core.security.CredentialStore
import com.ancilla.companion.core.security.InMemorySecretStorage
import com.ancilla.companion.core.security.PairedCredentials
import com.ancilla.companion.core.security.PinningTlsFactory
import okhttp3.Request
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File
import java.io.FileInputStream
import java.net.InetAddress
import java.security.KeyStore
import java.security.SecureRandom
import java.security.cert.X509Certificate
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLHandshakeException

class PinningTlsFactoryTest {

    private data class SelfSignedFixture(
        val sslContext: SSLContext,
        val cert: X509Certificate,
        val spkiPinHex: String,
    )

    private fun createSelfSignedCert(validityDays: Int = 365, startDateArg: String? = null): SelfSignedFixture {
        val tempDir = File(System.getProperty("java.io.tmpdir"), "ancilla-tls-test-${System.nanoTime()}")
        tempDir.mkdirs()
        val p12File = File(tempDir, "test.p12")
        val password = "changeit"
        val keytoolName = if ((System.getProperty("os.name") ?: "").lowercase().contains("win")) "keytool.exe" else "keytool"
        val keytool = File(System.getProperty("java.home"), "bin/$keytoolName").absolutePath

        val args = mutableListOf(
            keytool,
            "-genkeypair",
            "-alias", "ancilla-test",
            "-keyalg", "RSA",
            "-keysize", "2048",
            "-validity", validityDays.toString(),
            "-dname", "CN=ancilla-lan.local",
            "-ext", "SAN=IP:127.0.0.1,DNS:localhost",
            "-storetype", "PKCS12",
            "-keystore", p12File.absolutePath,
            "-storepass", password,
            "-keypass", password,
        )
        if (startDateArg != null) {
            args += listOf("-startdate", startDateArg)
        }
        val proc = ProcessBuilder(args).redirectErrorStream(true).start()
        val out = proc.inputStream.bufferedReader().readText()
        val code = proc.waitFor()
        if (code != 0) {
            tempDir.deleteRecursively()
            error("keytool failed ($code): $out")
        }

        val ks = KeyStore.getInstance("PKCS12")
        FileInputStream(p12File).use { ks.load(it, password.toCharArray()) }
        val kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm())
        kmf.init(ks, password.toCharArray())
        val sslContext = SSLContext.getInstance("TLS")
        sslContext.init(kmf.keyManagers, null, SecureRandom())
        val cert = ks.getCertificate("ancilla-test") as X509Certificate
        val pin = PinningTlsFactory.sha256SpkiHex(cert)
        tempDir.deleteRecursively()
        return SelfSignedFixture(sslContext, cert, pin)
    }

    @Test
    fun `lan pinned client accepts matching SPKI pin and rejects mismatch`() {
        val fixture = createSelfSignedCert()
        val server = MockWebServer()
        server.useHttps(fixture.sslContext.socketFactory, false)
        server.enqueue(MockResponse().setBody("""{"ok":true}"""))
        server.start(InetAddress.getByName("127.0.0.1"), 0)
        try {
            val baseUrl = "https://127.0.0.1:${server.port}/ping"
            val host = "127.0.0.1"

            val goodClient = PinningTlsFactory.createLanClient(
                pinSha256Hex = "sha256/${fixture.spkiPinHex.uppercase()}",
                lanHosts = setOf(host),
            )
            goodClient.newCall(Request.Builder().url(baseUrl).build()).execute().use { resp ->
                assertEquals(200, resp.code)
                assertEquals("""{"ok":true}""", resp.body.string())
            }

            val badPin = "0".repeat(64)
            val badClient = PinningTlsFactory.createLanClient(
                pinSha256Hex = badPin,
                lanHosts = setOf(host),
            )
            try {
                badClient.newCall(Request.Builder().url(baseUrl).build()).execute().use {
                    fail("Expected TLS handshake failure on SPKI pin mismatch")
                }
            } catch (_: SSLHandshakeException) {
                // Expected
            }
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `remote standard client rejects untrusted self-signed certificate`() {
        val fixture = createSelfSignedCert()
        val server = MockWebServer()
        server.useHttps(fixture.sslContext.socketFactory, false)
        server.enqueue(MockResponse().setBody("should-not-reach"))
        server.start(InetAddress.getByName("127.0.0.1"), 0)
        try {
            val remoteClient = PinningTlsFactory.createRemoteClient()
            try {
                remoteClient.newCall(Request.Builder().url("https://127.0.0.1:${server.port}/ping").build()).execute().use {
                    fail("Expected remote system TrustManager to reject self-signed cert")
                }
            } catch (_: SSLHandshakeException) {
                // Expected
            }
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `trust manager rejects expired certificate even if SPKI pin matches`() {
        val expired = createSelfSignedCert(validityDays = 1, startDateArg = "2020/01/01 00:00:00")
        val tm = PinningTlsFactory.createPinnedTrustManager(expired.spkiPinHex)
        try {
            tm.checkServerTrusted(arrayOf(expired.cert), "RSA")
            fail("Expected expired certificate to be rejected")
        } catch (_: Exception) {
            // Expected CertificateExpiredException
        }
        assertFalse(PinningTlsFactory.constantTimeEquals("a".repeat(64), "b".repeat(64)))
        assertTrue(PinningTlsFactory.constantTimeEquals(expired.spkiPinHex, expired.spkiPinHex))
    }

    @Test
    fun `lan pinned client accepts RFC 7469 sha256 base64 pin and rejects base64 mismatch`() {
        val fixture = createSelfSignedCert()
        val base64Pin = PinningTlsFactory.sha256SpkiBase64(fixture.cert)
        val rawBase64 = base64Pin.removePrefix("sha256/")
        assertEquals(fixture.spkiPinHex, PinningTlsFactory.normalizePinHex(base64Pin))
        assertEquals(fixture.spkiPinHex, PinningTlsFactory.normalizePinHex(rawBase64))

        val server = MockWebServer()
        server.useHttps(fixture.sslContext.socketFactory, false)
        server.enqueue(MockResponse().setBody("""{"ok":true}"""))
        server.enqueue(MockResponse().setBody("""{"ok":true}"""))
        server.start(InetAddress.getByName("127.0.0.1"), 0)
        try {
            val baseUrl = "https://127.0.0.1:${server.port}/ping"
            val host = "127.0.0.1"

            val b64Client = PinningTlsFactory.createLanClient(
                pinSha256Hex = base64Pin,
                lanHosts = setOf(host),
            )
            b64Client.newCall(Request.Builder().url(baseUrl).build()).execute().use { resp ->
                assertEquals(200, resp.code)
            }

            val rawB64Client = PinningTlsFactory.createLanClient(
                pinSha256Hex = rawBase64,
                lanHosts = setOf(host),
            )
            rawB64Client.newCall(Request.Builder().url(baseUrl).build()).execute().use { resp ->
                assertEquals(200, resp.code)
            }

            val wrongBase64Pin = "sha256/" + java.util.Base64.getEncoder().encodeToString(ByteArray(32) { 0x42 })
            val badClient = PinningTlsFactory.createLanClient(
                pinSha256Hex = wrongBase64Pin,
                lanHosts = setOf(host),
            )
            try {
                badClient.newCall(Request.Builder().url(baseUrl).build()).execute().use {
                    fail("Expected TLS handshake failure on base64 SPKI pin mismatch")
                }
            } catch (_: SSLHandshakeException) {
                // Expected
            }
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `credential store preserves Base64 case of sha256 SPKI pin`() {
        val store = CredentialStore(InMemorySecretStorage())
        val serverPin = "sha256/dccKrIVO1+fPL+8YBrAX1wkkIzoK7txPptB4Q+RFPEE="
        store.save(
            PairedCredentials(
                deviceId = "dev-1",
                deviceToken = "tok-1",
                serverId = "srv-1",
                lanUrls = listOf("https://192.168.1.10:8443/"),
                certPinSha256 = "  $serverPin  ",
            ),
        )
        val loaded = store.load()
        assertEquals(serverPin, loaded?.certPinSha256)
        assertEquals(listOf("https://192.168.1.10:8443"), loaded?.lanUrls)
    }
}
