package com.ancilla.companion

import com.ancilla.companion.core.model.ConversationTurnRequest
import com.ancilla.companion.core.network.ConnectionManager
import com.ancilla.companion.core.network.ConnectionMode
import com.ancilla.companion.core.security.CredentialStore
import com.ancilla.companion.core.security.InMemorySecretStorage
import com.ancilla.companion.core.security.PairedCredentials
import kotlinx.coroutines.test.runTest
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.IOException

class ConnectionManagerTest {

    @Test
    fun `prefers LAN, falls back to remote, goes offline, and recovers on reconnect`() = runTest {
        val lanServer = MockWebServer()
        val remoteServer = MockWebServer()
        lanServer.start()
        remoteServer.start()

        val lanUrl = lanServer.url("/").toString().trimEnd('/')
        val remoteUrl = remoteServer.url("/").toString().trimEnd('/')

        val credStore = CredentialStore(InMemorySecretStorage())
        credStore.save(
            PairedCredentials(
                deviceId = "dev-1",
                deviceToken = "tok-secret-123",
                serverId = "srv-1",
                lanUrls = listOf(lanUrl),
                remoteUrl = remoteUrl,
                pairedAt = 1000L,
            ),
        )

        val manager = ConnectionManager(credentialStore = credStore, probeTimeoutMs = 1_500L)

        // 1. Both LAN and remote up -> picks LAN first
        lanServer.enqueue(
            MockResponse().setBody("""{"lanUrls":["$lanUrl"],"remoteUrl":"$remoteUrl","tunnelStatus":"running"}"""),
        )
        val epLan = manager.resolveAndConnect()
        assertNotNull(epLan)
        assertEquals(ConnectionMode.LAN, epLan!!.mode)
        assertEquals(ConnectionMode.LAN, manager.snapshot.value.mode)
        assertEquals("Bearer tok-secret-123", lanServer.takeRequest().getHeader("Authorization"))

        // 2. LAN fails -> falls back to remote
        lanServer.enqueue(MockResponse().setResponseCode(503))
        remoteServer.enqueue(
            MockResponse().setBody("""{"lanUrls":["$lanUrl"],"remoteUrl":"$remoteUrl","tunnelStatus":"running"}"""),
        )
        val epRemote = manager.resolveAndConnect()
        assertNotNull(epRemote)
        assertEquals(ConnectionMode.REMOTE, epRemote!!.mode)
        assertEquals(ConnectionMode.REMOTE, manager.snapshot.value.mode)

        // 3. Both down -> offline cleanly
        lanServer.shutdown()
        remoteServer.shutdown()
        val epOffline = manager.resolveAndConnect()
        assertNull(epOffline)
        assertEquals(ConnectionMode.OFFLINE, manager.snapshot.value.mode)

        // 4. Reconnect recovers when a LAN endpoint is reachable again
        val recoveredLan = MockWebServer()
        recoveredLan.start()
        try {
            val recoveredUrl = recoveredLan.url("/").toString().trimEnd('/')
            recoveredLan.enqueue(
                MockResponse().setBody("""{"lanUrls":["$recoveredUrl"],"tunnelStatus":"inactive"}"""),
            )
            val epRecovered = manager.resolveAndConnect(discoveredLanUrls = listOf(recoveredUrl))
            assertNotNull(epRecovered)
            assertEquals(ConnectionMode.LAN, epRecovered!!.mode)
            assertEquals(recoveredUrl, epRecovered.baseUrl)
        } finally {
            recoveredLan.shutdown()
        }
    }

    @Test
    fun `mid-session LAN drop invalidates activeEndpoint, transitions to OFFLINE, and re-probes REMOTE`() = runTest {
        val lanServer = MockWebServer()
        val remoteServer = MockWebServer()
        lanServer.start()
        remoteServer.start()
        try {
            val lanUrl = lanServer.url("/").toString().trimEnd('/')
            val remoteUrl = remoteServer.url("/").toString().trimEnd('/')

            val credStore = CredentialStore(InMemorySecretStorage())
            credStore.save(
                PairedCredentials(
                    deviceId = "dev-1",
                    deviceToken = "tok-secret-123",
                    serverId = "srv-1",
                    lanUrls = listOf(lanUrl),
                    remoteUrl = remoteUrl,
                    pairedAt = 1000L,
                ),
            )

            val manager = ConnectionManager(credentialStore = credStore, probeTimeoutMs = 1_500L)

            // 1. Connect to LAN
            lanServer.enqueue(
                MockResponse().setBody("""{"lanUrls":["$lanUrl"],"remoteUrl":"$remoteUrl","tunnelStatus":"running"}"""),
            )
            val ep = manager.resolveAndConnect()
            assertEquals(ConnectionMode.LAN, ep?.mode)

            // 2. Shut down LAN mid-session -> pullSync must throw IOException AND clear activeEndpoint -> OFFLINE
            lanServer.shutdown()
            try {
                manager.pullSync(sinceSeq = 0L, sessionCursor = 0L, deviceId = "dev-1")
                fail("Expected IOException when LAN dropped mid-session")
            } catch (_: IOException) {
                // Expected
            }
            assertNull(manager.currentEndpoint())
            assertEquals(ConnectionMode.OFFLINE, manager.snapshot.value.mode)

            // 3. Subsequent API call automatically re-probes and fails over to REMOTE
            remoteServer.enqueue(
                MockResponse().setBody("""{"lanUrls":[],"remoteUrl":"$remoteUrl","tunnelStatus":"running"}"""),
            )
            remoteServer.enqueue(
                MockResponse().setBody("""{"serverSeq":5}"""),
            )
            val pulled = manager.pullSync(sinceSeq = 0L, sessionCursor = 0L, deviceId = "dev-1")
            assertEquals(5L, pulled.serverSeq)
            assertEquals(ConnectionMode.REMOTE, manager.currentEndpoint()?.mode)
            assertEquals(ConnectionMode.REMOTE, manager.snapshot.value.mode)
        } finally {
            try { lanServer.shutdown() } catch (_: Throwable) {}
            try { remoteServer.shutdown() } catch (_: Throwable) {}
        }
    }

    @Test
    fun `companion approvals and connected turn requests align with M1 routes`() = runTest {
        val server = MockWebServer()
        server.start()
        try {
            val baseUrl = server.url("/").toString().trimEnd('/')
            val credStore = CredentialStore(InMemorySecretStorage())
            credStore.save(
                PairedCredentials(
                    deviceId = "dev-1",
                    deviceToken = "tok-1",
                    serverId = "srv-1",
                    lanUrls = listOf(baseUrl),
                ),
            )
            val manager = ConnectionManager(credentialStore = credStore, probeTimeoutMs = 1_500L)
            server.enqueue(MockResponse().setBody("""{"lanUrls":["$baseUrl"],"tunnelStatus":"inactive"}"""))
            manager.resolveAndConnect()

            // Test POST /api/companion/approvals/:id/decide
            server.enqueue(MockResponse().setBody("""{"ok":true,"message":"Approved","pending":[]}"""))
            manager.decideCompanionApproval("auth_123", allow = true)

            server.takeRequest() // connectivity probe
            val approvalReq = server.takeRequest()
            assertEquals("/api/companion/approvals/auth_123/decide", approvalReq.path)
            assertEquals("""{"allow":true}""", approvalReq.body.readUtf8())

            // Test POST /api/companion/conversations/:id/turns with createIfMissing=true & assistantUtterance
            server.enqueue(
                MockResponse().setBody(
                    """{"ok":true,"conversationId":"mob-1","turn":1,"assistantUtterance":{"id":9,"turn":1,"text":"Done on desktop","serverSeq":22}}""",
                ),
            )
            val turnResp = manager.submitConversationTurn(
                conversationId = "mob-1",
                request = ConversationTurnRequest(
                    text = "Check build",
                    deviceId = "dev-1",
                    clientTurnId = "ct-1",
                ),
            )
            val turnReq = server.takeRequest()
            assertEquals("/api/companion/conversations/mob-1/turns", turnReq.path)
            assertTrue(turnReq.body.readUtf8().contains(""""createIfMissing":true"""))
            assertEquals("Done on desktop", turnResp.effectiveReplyText())
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `connects directly to Ancilla Cloud remote endpoint and decides connector approval cards`() = runTest {
        val cloudServer = MockWebServer()
        cloudServer.start()
        try {
            val cloudUrl = cloudServer.url("/").toString().trimEnd('/')
            val credStore = CredentialStore(InMemorySecretStorage())
            credStore.save(
                PairedCredentials(
                    deviceId = "dev-cloud-1",
                    deviceToken = "anc_dev_cloud_tok",
                    serverId = "srv-cloud-1",
                    lanUrls = emptyList(),
                    remoteUrl = cloudUrl,
                    pairedAt = 2000L,
                ),
            )
            val manager = ConnectionManager(credentialStore = credStore, probeTimeoutMs = 1_500L)
            cloudServer.enqueue(
                MockResponse().setBody("""{"lanUrls":[],"remoteUrl":"$cloudUrl","tunnelStatus":"running","serverRole":"cloud"}"""),
            )
            val ep = manager.resolveAndConnect()
            assertNotNull(ep)
            assertEquals(ConnectionMode.REMOTE, ep!!.mode)
            assertEquals("cloud", manager.snapshot.value.serverRole)

            cloudServer.enqueue(
                MockResponse().setBody(
                    """{
                      "serverSeq": 12,
                      "pendingConnectorApprovals": [
                        {
                          "id": "wq_gce_1",
                          "connector": "google_compute",
                          "connectorName": "Google Compute Engine",
                          "tool": "create_instance",
                          "what": "Provision a temporary managed worker VM",
                          "target": "my-proj/us-east1-b/ancilla-worker-1",
                          "fields": [
                            {"name": "project", "value": "my-proj"},
                            {"name": "zone", "value": "us-east1-b"},
                            {"name": "name", "value": "ancilla-worker-1"},
                            {"name": "machineType", "value": "e2-small"},
                            {"name": "imageFamily", "value": "debian-12"},
                            {"name": "imageProject", "value": "debian-cloud"},
                            {"name": "maintenancePolicy", "value": "MIGRATE"},
                            {"name": "estimated_cost", "value": "$0.0170/hr (~$12.23/mo; ~$0.0170 for 60m lease)"},
                            {"name": "expiration_policy", "value": "Auto-reap after 60 minutes (managed worker prefix \"ancilla-worker-\")"}
                          ],
                          "hash": "abc123",
                          "proposal": false
                        }
                      ]
                    }""",
                ),
            )
            val synced = manager.pullSync(sinceSeq = 0L, sessionCursor = 0L, deviceId = "dev-cloud-1")
            val approvals = synced.allPendingApprovals()
            assertEquals(1, approvals.size)
            assertEquals("connector_question", approvals[0].source)
            assertTrue(approvals[0].title.contains("Google Compute Engine"))
            assertTrue(approvals[0].detail.contains("e2-small"))
            assertTrue(approvals[0].detail.contains("$12.23/mo"))
            assertTrue(approvals[0].detail.contains("Auto-reap after 60 minutes"))
            assertTrue(
                "estimated_cost must be prioritized ahead of raw args so it is never truncated",
                approvals[0].detail.indexOf("estimated_cost=") < approvals[0].detail.indexOf("project="),
            )

            cloudServer.enqueue(MockResponse().setBody("""{"ok":true}"""))
            manager.decideConnectorQuestion("wq_gce_1", allow = true)

            cloudServer.takeRequest() // connectivity
            cloudServer.takeRequest() // sync
            val decisionReq = cloudServer.takeRequest()
            assertEquals("/api/assistant/connectors/question/wq_gce_1", decisionReq.path)
            assertEquals("""{"answer":"do"}""", decisionReq.body.readUtf8())
        } finally {
            cloudServer.shutdown()
        }
    }

    @Test
    fun `remote cloud probe clears stale lanUrls so subsequent reconnects skip dead LAN probes`() = runTest {
        val staleLanServer = MockWebServer()
        val cloudServer = MockWebServer()
        staleLanServer.start()
        cloudServer.start()
        try {
            val staleLanUrl = staleLanServer.url("/").toString().trimEnd('/')
            val cloudUrl = cloudServer.url("/").toString().trimEnd('/')

            val credStore = CredentialStore(InMemorySecretStorage())
            credStore.save(
                PairedCredentials(
                    deviceId = "dev-cloud-2",
                    deviceToken = "anc_dev_cloud_tok_2",
                    serverId = "srv-cloud-2",
                    lanUrls = listOf(staleLanUrl),
                    remoteUrl = cloudUrl,
                    pairedAt = 2500L,
                ),
            )
            val manager = ConnectionManager(credentialStore = credStore, probeTimeoutMs = 1_500L)

            // 1. Initial reconnect probes stale LAN (503), then succeeds on REMOTE cloud endpoint
            staleLanServer.enqueue(MockResponse().setResponseCode(503))
            cloudServer.enqueue(
                MockResponse().setBody("""{"lanUrls":[],"remoteUrl":"$cloudUrl","tunnelStatus":"running","serverRole":"cloud"}"""),
            )
            val firstEp = manager.resolveAndConnect()
            assertNotNull(firstEp)
            assertEquals(ConnectionMode.REMOTE, firstEp!!.mode)
            assertEquals("cloud", manager.snapshot.value.serverRole)
            assertEquals(1, staleLanServer.requestCount)
            assertEquals(emptyList<String>(), credStore.load()!!.lanUrls)
            assertEquals(cloudUrl, credStore.load()!!.remoteUrl)

            // 2. Next reconnect goes straight to REMOTE without probing the cleared stale LAN URL;
            // blank remoteUrl in response must never wipe the working stored remoteUrl.
            cloudServer.enqueue(
                MockResponse().setBody("""{"lanUrls":[],"remoteUrl":"","tunnelStatus":"running","serverRole":"cloud"}"""),
            )
            val secondEp = manager.resolveAndConnect()
            assertNotNull(secondEp)
            assertEquals(ConnectionMode.REMOTE, secondEp!!.mode)
            assertEquals(cloudUrl, credStore.load()!!.remoteUrl)
            assertEquals(
                "Subsequent reconnects must not probe stale LAN endpoints cleared by cloud serverRole",
                1,
                staleLanServer.requestCount,
            )
        } finally {
            try { staleLanServer.shutdown() } catch (_: Throwable) {}
            try { cloudServer.shutdown() } catch (_: Throwable) {}
        }
    }

    @Test
    fun `remote desktop probe updates stored endpoints without clearing existing lanUrls when empty`() = runTest {
        val staleLanServer = MockWebServer()
        val remoteDesktopServer = MockWebServer()
        staleLanServer.start()
        remoteDesktopServer.start()
        try {
            val existingLanUrl = staleLanServer.url("/").toString().trimEnd('/')
            val remoteUrl = remoteDesktopServer.url("/").toString().trimEnd('/')
            val refreshedLanUrl = "https://192.168.1.99:3128"

            val credStore = CredentialStore(InMemorySecretStorage())
            credStore.save(
                PairedCredentials(
                    deviceId = "dev-desk-1",
                    deviceToken = "anc_dev_desk_tok_1",
                    serverId = "srv-desk-1",
                    lanUrls = listOf(existingLanUrl),
                    remoteUrl = remoteUrl,
                    pairedAt = 3000L,
                ),
            )
            val manager = ConnectionManager(credentialStore = credStore, probeTimeoutMs = 1_500L)

            staleLanServer.enqueue(MockResponse().setResponseCode(503))
            remoteDesktopServer.enqueue(
                MockResponse().setBody(
                    """{"lanUrls":["$refreshedLanUrl"],"remoteUrl":"$remoteUrl","certPinSha256":"aabbcc","tunnelStatus":"running","serverRole":"desktop"}""",
                ),
            )
            val ep = manager.resolveAndConnect()
            assertNotNull(ep)
            assertEquals(ConnectionMode.REMOTE, ep!!.mode)
            assertEquals("desktop", manager.snapshot.value.serverRole)
            val updated = credStore.load()!!
            assertTrue(updated.lanUrls.contains(refreshedLanUrl))
            assertTrue(updated.lanUrls.contains(existingLanUrl))
            assertEquals("aabbcc", updated.certPinSha256)
        } finally {
            try { staleLanServer.shutdown() } catch (_: Throwable) {}
            try { remoteDesktopServer.shutdown() } catch (_: Throwable) {}
        }
    }
}
