package dev.buildmesh.remote

import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.*
// okhttp3 has a `Dispatcher` of its own, so the MockWebServer one is named explicitly.
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.*
import org.junit.Assert.*
import org.junit.Test

class RemoteSocketTest {
    @Test fun stopThenImmediateRestartKeepsNewSocketAndRejectsOldOutput() = runBlocking {
        MockWebServer().use { server ->
            val servers = Channel<WebSocket>(Channel.UNLIMITED)
            val received = Channel<String>(Channel.UNLIMITED)
            val statuses = Channel<String>(Channel.UNLIMITED)
            repeat(2) { index ->
                server.enqueue(MockResponse().setBody(JsonObject(MobileWireFixtures.obj("ws_ticket") + ("ticket" to JsonPrimitive("ticket-$index"))).toString()))
                server.enqueue(MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                    override fun onOpen(webSocket: WebSocket, response: Response) { servers.trySend(webSocket) }
                }))
            }
            val api = BuildmeshApi(server.url("/").toString())
            val socket = RemoteSocket(api, this, "terminal", 7, onStatus = { statuses.trySend(it) },
                onData = { received.trySend(it.toString(Charsets.UTF_8)) }, onUnauthorized = { fail("Unexpected unauthorized") })
            try {
                socket.start()
                val first = withTimeout(5000) { servers.receive() }
                withTimeout(5000) { while (statuses.receive() != "Connected") { } }
                first.send("first")
                assertEquals("first", withTimeout(5000) { received.receive() })
                socket.stop(); socket.start()
                val second = withTimeout(5000) { servers.receive() }
                withTimeout(5000) { while (statuses.receive() != "Connected") { } }
                first.send("stale")
                second.send("new")
                assertEquals("new", withTimeout(5000) { received.receive() })
                assertTrue(socket.send("input"))
                val paths = List(4) { server.takeRequest(5, TimeUnit.SECONDS)!!.path }
                assertEquals(listOf("/api/ws-ticket", "/ws/terminal/7?ticket=ticket-0", "/api/ws-ticket", "/ws/terminal/7?ticket=ticket-1"), paths)
            } finally { socket.stop(); api.close(); servers.cancel(); received.cancel(); statuses.cancel() }
        }
    }

    @Test fun authenticationFailureStopsReconnectAndBackgroundStopSendsNothing() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setResponseCode(401).setBody("{\"error\":\"revoked\"}"))
            val revoked = CompletableDeferred<Unit>()
            val api = BuildmeshApi(server.url("/").toString())
            val socket = RemoteSocket(api, this, "events", onData = { fail("Unexpected output") }, onUnauthorized = { revoked.complete(Unit) })
            socket.start()
            withTimeout(5000) { revoked.await() }
            socket.stop()
            assertFalse(socket.send("unsent"))
            assertEquals(1, server.requestCount)
            api.close()
        }
    }

    @Test fun aRefusedHandshakeRetriesWithTheNewTicketAndConnects() = runBlocking {
        // A refused handshake is not the desktop's verdict on this device: 403 is
        // a ticket minted for another target, and 401 a ticket that expired or
        // was already used (issue #2317). Neither may revoke the device.
        //
        // Issue #2898: the previous version of this test served one fixture
        // ticket for every mint and only counted mints, so a client that kept
        // presenting the original single-use ticket and never connected still
        // passed. Each mint now returns a distinct ticket and the dispatcher
        // records the ticket every upgrade presents, so a replay fails here.
        listOf(403, 401).forEach { status ->
            MockWebServer().use { server ->
                val mints = AtomicInteger()
                val upgrades = AtomicInteger()
                val presented = Channel<String>(Channel.UNLIMITED)
                val statuses = Channel<String>(Channel.UNLIMITED)
                val received = Channel<String>(Channel.UNLIMITED)
                server.dispatcher = object : Dispatcher() {
                    override fun dispatch(request: RecordedRequest): MockResponse = when (request.path?.substringBefore('?')) {
                        "/api/ws-ticket" -> {
                            val ticket = "ticket-${mints.incrementAndGet()}"
                            MockResponse().setBody(
                                JsonObject(MobileWireFixtures.obj("ws_ticket") + ("ticket" to JsonPrimitive(ticket))).toString(),
                            )
                        }
                        // The first upgrade is refused with the status under
                        // test; the retry carries a fresh ticket and upgrades.
                        "/ws/events" -> {
                            presented.trySend(request.requestUrl?.queryParameter("ticket").orEmpty())
                            if (upgrades.incrementAndGet() == 1) {
                                MockResponse().setResponseCode(status)
                            } else {
                                MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                                    override fun onOpen(webSocket: WebSocket, response: Response) { webSocket.send("hello") }
                                })
                            }
                        }
                        else -> MockResponse().setResponseCode(404)
                    }
                }
                val revoked = CompletableDeferred<Unit>()
                val api = BuildmeshApi(server.url("/").toString())
                val socket = RemoteSocket(api, this, "events", onStatus = { statuses.trySend(it) },
                    onData = { received.trySend(it.toString(Charsets.UTF_8)) }, onUnauthorized = { revoked.complete(Unit) })
                socket.start()
                try {
                    withTimeout(20000) { while (statuses.receive() != "Connected") { } }
                    assertEquals("the retried upgrade must be the live socket ($status)", "hello", withTimeout(5000) { received.receive() })
                    val firstTicket = withTimeout(5000) { presented.receive() }
                    val secondTicket = withTimeout(5000) { presented.receive() }
                    assertEquals("the refused upgrade presented the first mint ($status)", "ticket-1", firstTicket)
                    assertNotEquals("a retry must present a newly minted ticket ($status)", firstTicket, secondTicket)
                    assertEquals("the retry must present the second mint, not a replay ($status)", "ticket-2", secondTicket)
                    assertEquals("each handshake attempt mints its own ticket ($status)", 2L, mints.get().toLong())
                    assertFalse("a refused handshake must not revoke the device ($status)", revoked.isCompleted)
                } finally { socket.stop(); api.close(); presented.cancel(); statuses.cancel(); received.cancel() }
            }
        }
    }
}
