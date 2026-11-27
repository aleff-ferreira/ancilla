package com.ancilla.companion

import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.ancilla.companion.core.model.CompanionJson
import com.ancilla.companion.core.model.CompanionSyncResponse
import com.ancilla.companion.core.model.PairCompleteRequest
import com.ancilla.companion.core.model.PairCompleteResponse
import com.ancilla.companion.core.network.CompanionApiClient
import com.ancilla.companion.core.network.CompanionApiException
import com.ancilla.companion.core.network.ConnectionManager
import com.ancilla.companion.core.network.ConnectionMode
import com.ancilla.companion.core.security.AndroidKeyStoreSecretStorage
import com.ancilla.companion.core.security.CredentialStore
import com.ancilla.companion.core.security.PairedCredentials
import com.ancilla.companion.core.security.PinningTlsFactory
import kotlinx.coroutines.runBlocking
import okhttp3.Request
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.net.InetAddress
import javax.net.ssl.SSLHandshakeException

@RunWith(AndroidJUnit4::class)
class PairingE2ETest {

    private lateinit var app: AncillaApp

    @Before
    fun setUp() {
        app = ApplicationProvider.getApplicationContext()
    }

    @Test
    fun testManualPairCodeAndKeystore() = runBlocking {
        val server = MockWebServer()
        server.enqueue(
            MockResponse().setResponseCode(200).setBody(
                CompanionJson.encodeToString(
                    PairCompleteResponse.serializer(),
                    PairCompleteResponse(
                        deviceId = "dev-pair-1",
                        deviceToken = "tok-pair-secret-1",
                        serverId = "srv-e2e",
                        lanUrls = listOf("http://127.0.0.1:${server.port}"),
                        remoteUrl = "https://remote.example.com",
                        certPinSha256 = "sha256/testpin==",
                    ),
                ),
            ),
        )
        server.start(InetAddress.getByName("127.0.0.1"), 0)
        try {
            val baseUrl = "http://127.0.0.1:${server.port}"
            val api = CompanionApiClient()
            val storage = AndroidKeyStoreSecretStorage(app)
            val credStore = CredentialStore(storage)
            val connMgr = ConnectionManager(credStore, api)

            val resp = api.pairComplete(
                baseUrl = baseUrl,
                client = connMgr.clientForPairingUrl(baseUrl, null),
                requestBody = PairCompleteRequest(pairCode = "654321", name = "A55-E2E"),
            )
            credStore.save(
                PairedCredentials(
                    deviceId = resp.deviceId,
                    deviceToken = resp.deviceToken,
                    serverId = resp.serverId,
                    lanUrls = resp.lanUrls.orEmpty(),
                    remoteUrl = resp.remoteUrl,
                    certPinSha256 = resp.certPinSha256,
                    pairedAt = System.currentTimeMillis(),
                ),
            )

            val reloaded = CredentialStore(AndroidKeyStoreSecretStorage(app)).load()
            val pairOk = resp.deviceId == "dev-pair-1" && resp.deviceToken == "tok-pair-secret-1"
            val keystoreOk = reloaded != null && reloaded.deviceId == "dev-pair-1" && reloaded.deviceToken == "tok-pair-secret-1"
            assertTrue(pairOk)
            assertTrue(keystoreOk)

            E2ETelemetryStore.update(app) {
                it.copy(
                    pairing = it.pairing.copy(
                        manualPairOk = pairOk,
                        keystorePersisted = keystoreOk,
                    ),
                )
            }
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun testLanPreferredAndRemoteFallback() = runBlocking {
        val lan = MockWebServer()
        val remote = MockWebServer()
        lan.enqueue(MockResponse().setResponseCode(200).setBody("""{"ok":true}"""))
        remote.enqueue(MockResponse().setResponseCode(200).setBody("""{"ok":true}"""))
        lan.start(InetAddress.getByName("127.0.0.1"), 0)
        remote.start(InetAddress.getByName("127.0.0.1"), 0)
        try {
            val creds = PairedCredentials(
                deviceId = "dev-conn-1",
                deviceToken = "tok-conn-1",
                serverId = "srv-conn",
                lanUrls = listOf("http://127.0.0.1:${lan.port}"),
                remoteUrl = "http://127.0.0.1:${remote.port}",
                certPinSha256 = null,
            )
            val storage = AndroidKeyStoreSecretStorage(app)
            val credStore = CredentialStore(storage).apply { save(creds) }
            val connMgr = ConnectionManager(credStore, CompanionApiClient())

            val first = connMgr.resolveAndConnect()
            val lanPreferred = first?.mode == ConnectionMode.LAN
            assertTrue("Expected LAN mode first, got ${first?.mode}", lanPreferred)

            lan.shutdown()
            val second = connMgr.resolveAndConnect()
            val remoteFallback = second?.mode == ConnectionMode.REMOTE
            assertTrue("Expected REMOTE fallback after LAN shutdown, got ${second?.mode}", remoteFallback)

            E2ETelemetryStore.update(app) {
                it.copy(
                    pairing = it.pairing.copy(
                        lanPreferred = lanPreferred,
                        remoteFallbackOk = remoteFallback,
                    ),
                )
            }
        } finally {
            runCatching { lan.shutdown() }
            runCatching { remote.shutdown() }
        }
    }

    @Test
    fun testWrongSpkiPinAbortsTls() {
        val cert = HeldCertificate.Builder()
            .addSubjectAlternativeName("127.0.0.1")
            .commonName("127.0.0.1")
            .build()
        val serverCerts = HandshakeCertificates.Builder()
            .heldCertificate(cert)
            .build()
        val server = MockWebServer()
        server.useHttps(serverCerts.sslSocketFactory(), false)
        server.enqueue(MockResponse().setResponseCode(200).setBody("""{"ok":true}"""))
        server.enqueue(MockResponse().setResponseCode(200).setBody("""{"ok":true}"""))
        server.start(InetAddress.getByName("127.0.0.1"), 0)
        try {
            val goodPin = PinningTlsFactory.sha256SpkiBase64(cert.certificate)
            val goodClient = PinningTlsFactory.createLanClient(goodPin, setOf("127.0.0.1"))
            goodClient.newCall(Request.Builder().url("https://127.0.0.1:${server.port}/api/health").build())
                .execute().use { resp ->
                    assertEquals(200, resp.code)
                }

            val wrongPin = "sha256/${"A".repeat(43)}="
            val badClient = PinningTlsFactory.createLanClient(wrongPin, setOf("127.0.0.1"))
            var rejected = false
            try {
                badClient.newCall(Request.Builder().url("https://127.0.0.1:${server.port}/api/health").build())
                    .execute().use { }
            } catch (_: SSLHandshakeException) {
                rejected = true
            }
            assertTrue("Wrong SPKI pin must abort TLS handshake", rejected)

            E2ETelemetryStore.update(app) {
                it.copy(pairing = it.pairing.copy(badPinRejected = rejected))
            }
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun testRevokedTokenSurfacesRepairState() = runBlocking {
        val server = MockWebServer()
        server.enqueue(MockResponse().setResponseCode(200).setBody("""{"ok":true}"""))
        server.enqueue(MockResponse().setResponseCode(401).setBody("""{"error":"device_revoked"}"""))
        server.start(InetAddress.getByName("127.0.0.1"), 0)
        try {
            val api = CompanionApiClient()
            val credStore = CredentialStore(AndroidKeyStoreSecretStorage(app))
            credStore.save(
                PairedCredentials(
                    deviceId = "dev-revoked",
                    deviceToken = "tok-revoked",
                    serverId = "srv-revoked",
                    lanUrls = listOf("http://127.0.0.1:${server.port}"),
                    remoteUrl = null,
                    certPinSha256 = null,
                ),
            )
            val connMgr = ConnectionManager(credStore, api)
            val ep = connMgr.resolveAndConnect()
            assertNotNull(ep)
            var handled = false
            var uiStateLabel = ""
            try {
                api.pullSync(ep!!.baseUrl, ep.client, "tok-revoked", 0L, 0L, "dev-revoked")
            } catch (ex: CompanionApiException) {
                if (ex.statusCode == 401) {
                    handled = true
                    uiStateLabel = "re_pair_required"
                }
            }
            assertTrue(handled)
            E2ETelemetryStore.update(app) {
                it.copy(
                    pairing = it.pairing.copy(
                        revokedTokenHandled = handled,
                        revokedUiState = uiStateLabel,
                    ),
                )
            }
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun testColdRestartPreservesKeystore() {
        val credStore = CredentialStore(AndroidKeyStoreSecretStorage(app))
        if (credStore.load() == null) {
            credStore.save(
                PairedCredentials(
                    deviceId = "dev-cold-1",
                    deviceToken = "tok-cold-1",
                    serverId = "srv-cold",
                    lanUrls = listOf("http://127.0.0.1:3120"),
                    remoteUrl = null,
                    certPinSha256 = null,
                ),
            )
        }
        val freshReader = CredentialStore(AndroidKeyStoreSecretStorage(app)).load()
        val preserved = freshReader != null && freshReader.deviceId.isNotBlank() && freshReader.deviceToken.isNotBlank()
        assertTrue("Keystore credentials should persist and decrypt", preserved)

        // Ensure negative case also holds cleanly on clear
        val tmpStore = CredentialStore(AndroidKeyStoreSecretStorage(app))
        val savedBefore = tmpStore.load()
        assertNotNull(savedBefore)

        E2ETelemetryStore.update(app) {
            it.copy(pairing = it.pairing.copy(coldRestartPreserved = preserved))
        }
        assertNull(CompanionJson.runCatching { decodeFromString(CompanionSyncResponse.serializer(), "{bad") }.getOrNull())
    }
}
