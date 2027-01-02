package dev.buildmesh.remote

import android.app.Application
import androidx.activity.ComponentActivity
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.test.core.app.ApplicationProvider
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import java.util.concurrent.ConcurrentLinkedQueue

class UplinkScreenTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

    private fun row(status: String, vararg fields: Pair<String, JsonElement>) = JsonObject(MobileWireFixtures.obj("agent_node") +
        mapOf("id" to JsonPrimitive(7), "status" to JsonPrimitive(status), "process_running" to JsonPrimitive(true)) + fields)

    private fun lifecycle(kind: String, message: String, request: String = "null") = "lifecycle" to
        Json.parseToJsonElement("""{"session_id":7,"kind":"$kind","status":"awaiting_input","message":"$message","timestamp":"t1","request":$request}""")

    private fun uplink(vararg fields: Pair<String, JsonElement>) = JsonObject(MobileWireFixtures.obj("node_uplink") + fields).toString()

    private fun withNode(
        node: JsonObject,
        uplink: String = MobileWireFixtures.raw("node_uplink"),
        send: () -> MockResponse = { MockResponse().setBody("""{"delivery":"taken"}""") },
        terminal: () -> Unit = {},
        body: (ConcurrentLinkedQueue<Pair<String, String>>) -> Unit,
    ) {
        val app = ApplicationProvider.getApplicationContext<Application>()
        app.getSharedPreferences("drafts", 0).edit().clear().commit()
        val store = SessionStore(app)
        store.clear()
        MockWebServer().use { server ->
            val posts = ConcurrentLinkedQueue<Pair<String, String>>()
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val path = request.path.orEmpty()
                    if (path == "/api/session") return MockResponse().setResponseCode(204)
                    if (request.method == "POST" && path.startsWith("/api/nodes/")) posts.add(path to request.body.readUtf8())
                    return when {
                        path == "/api/meshes" -> MockResponse().setBody(MobileWireFixtures.raw("meshes"))
                        path == "/api/nodes" -> MockResponse().setBody(JsonArray(listOf(node)).toString())
                        path == "/api/providers" -> MockResponse().setBody(MobileWireFixtures.raw("providers"))
                        path.startsWith("/api/nodes/7/uplink?") -> MockResponse().setBody(uplink)
                        path.startsWith("/api/nodes/7/uplink/files") -> MockResponse().setBody("""["src/auth/redirect.ts"]""")
                        path == "/api/nodes/7/uplink/commands" -> MockResponse().setBody(MobileWireFixtures.raw("uplink_commands"))
                        path == "/api/nodes/7/uplink/prompts" -> send()
                        path == "/api/nodes/7/input" -> MockResponse().setResponseCode(204)
                        else -> MockResponse().setResponseCode(404)
                    }
                }
            }
            server.start(java.net.InetAddress.getByName("127.0.0.1"), 0)
            store.save(DeviceSession(server.url("/").toString(), null, "bm_session=test; Path=/; HttpOnly"))
            lateinit var vm: BuildmeshViewModel
            compose.runOnUiThread { vm = BuildmeshViewModel(app) }
            try {
                compose.waitUntil(10000) { !vm.state.value.restoring }
                compose.runOnUiThread { vm.resume() }
                compose.waitUntil(10000) { vm.state.value.loaded }
                compose.runOnUiThread { vm.pause() }
                compose.setContent { BuildmeshTheme {
                    val state by vm.state.collectAsState()
                    NodeScreen(state.nodes.firstOrNull() ?: node, vm, terminal, {}, {})
                } }
                body(posts)
            } finally { compose.runOnUiThread { vm.forget() } }
        }
    }

    private fun awaitText(text: String) = compose.waitUntil(10000) { compose.onAllNodesWithText(text, substring = true).fetchSemanticsNodes().isNotEmpty() }

    @Test fun aNodeOpensAsItsConversationWithTheTerminalOneTapAway() {
        var opened = 0
        withNode(row("running"), terminal = { opened++ }) { posts ->
            awaitText("Fix the login redirect")
            compose.onNodeWithText("The redirect keeps its query string now.").assertExists()
            compose.onNodeWithText("Edited 1 file, ran 1 command").performClick()
            compose.onNodeWithText("Edited src/auth/redirect.ts").performClick()
            compose.onNodeWithText("+go(path + query)").assertExists()
            compose.onNodeWithTag("uplink-working").assertTextContains("Working · 12m", substring = true)
            compose.onNodeWithText("Stop").performClick()
            compose.waitUntil(10000) { posts.isNotEmpty() }
            assertEquals("/api/nodes/7/input" to """{"seq":"\u001b"}""", posts.single())
            compose.onNodeWithText("Terminal").performClick()
            compose.runOnIdle { assertEquals(1, opened) }
            compose.onNodeWithText("Details").performClick()
            listOf("Rename", "Close", "Review changes", "Create pull request").forEach { compose.onNodeWithText(it).performScrollTo().assertIsDisplayed() }
            compose.onNodeWithTag("uplink-composer").assertDoesNotExist()
        }
    }

    @Test fun aRefusedPromptComesBackWithTheDesktopsSentenceAndRetriesUnderTheSameKey() {
        var refusals = 1
        withNode(row("ready"), send = {
            if (refusals-- > 0) MockResponse().setResponseCode(503).setBody("""{"error":"Nothing was sent; try again."}""")
            else MockResponse().setBody("""{"delivery":"queued"}""")
        }) { posts ->
            awaitText("Fix the login redirect")
            compose.onNodeWithTag("uplink-composer").performTextInput("Add a test")
            compose.onNodeWithText("Send").performClick()
            awaitText("Nothing was sent; try again.")
            compose.onNodeWithTag("uplink-composer").assertTextContains("Add a test")
            compose.onNodeWithText("Send").performClick()
            awaitText(QUEUED_NOTE)
            val keys = posts.map { Json.parseToJsonElement(it.second).obj().text("key") }
            assertEquals(2, keys.size)
            assertEquals(1, keys.distinct().size)
        }
    }

    @Test fun anAtSignOffersTheNodesFiles() {
        withNode(row("ready")) {
            awaitText("Fix the login redirect")
            compose.onNodeWithTag("uplink-composer").performTextInput("See @red")
            awaitText("src/auth/redirect.ts")
            compose.onNode(hasText("src/auth/redirect.ts") and hasClickAction()).performClick()
            compose.onNodeWithTag("uplink-composer").assertTextContains("See @src/auth/redirect.ts ")
        }
    }

    @Test fun theSlashButtonOffersTheAgentsCommandsAndShowsTheTerminalForItsOwn() {
        withNode(row("ready")) { posts ->
            awaitText("Fix the login redirect")
            compose.onNodeWithContentDescription("Commands and skills").performClick()
            awaitText("This project")
            compose.onNodeWithText("/ship <env>").performClick()
            compose.onNodeWithTag("uplink-composer").assertTextContains("/ship ")
            compose.onNodeWithText("/ship <env>").assertExists()
            compose.onNodeWithTag("uplink-composer").performTextReplacement("/compact")
            compose.onNodeWithText("Send").performClick()
            compose.waitUntil(10000) { posts.isNotEmpty() }
            compose.onNodeWithTag("uplink-terminal").assertExists()
            compose.onNodeWithContentDescription("Close the terminal panel").performClick()
            compose.onNodeWithTag("uplink-terminal").assertDoesNotExist()
        }
    }

    @Test fun aQuestionsAnswersFillTheComposer() {
        withNode(row("awaiting_input", lifecycle("question_requested", "Deploy where?", """{"choices":["Ship now","Wait"]}"""))) { posts ->
            awaitText("Deploy where?")
            compose.onAllNodesWithText("Deploy where?").assertCountEquals(1)
            compose.onNodeWithText("Wait").performClick()
            compose.onNodeWithTag("uplink-composer").assertTextContains("Wait")
            assertTrue("The tap alone must send nothing", posts.isEmpty())
        }
    }

    @Test fun aPermissionIsAnsweredFromTheCard() {
        withNode(row("awaiting_input", lifecycle("permission_requested", "Allow Bash: ls"))) { posts ->
            awaitText("Allow Bash: ls")
            compose.onNodeWithText("Allow (Y)").performClick()
            compose.waitUntil(10000) { posts.isNotEmpty() }
            assertEquals("/api/nodes/7/input" to """{"seq":"y\r"}""", posts.single())
        }
    }

    @Test fun anOutOfSyncReadOnlyUplinkPointsAtTheTerminal() {
        var opened = 0
        withNode(row("running"), uplink("sync" to JsonPrimitive("behind"), "read_only" to JsonPrimitive("Type into this agent's terminal.")), terminal = { opened++ }) {
            awaitText("Uplink is out of sync with the terminal.")
            compose.onNodeWithText("Switch to Terminal").performClick()
            compose.runOnIdle { assertEquals(1, opened) }
            compose.onNodeWithText("Type into this agent's terminal.").assertIsDisplayed()
            compose.onNodeWithTag("uplink-composer").assertDoesNotExist()
        }
    }

    @Test fun anUplinkWithNothingToShowSaysWhy() {
        withNode(row("ready"), MobileWireFixtures.raw("node_uplink_none")) {
            awaitText("This harness doesn't keep a transcript Buildmesh can read.")
            compose.onNodeWithText("Open terminal").assertIsDisplayed()
        }
    }
}
