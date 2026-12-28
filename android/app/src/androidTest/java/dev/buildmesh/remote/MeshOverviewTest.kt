package dev.buildmesh.remote

import android.app.Application
import android.graphics.Bitmap
import androidx.activity.ComponentActivity
import androidx.compose.material3.Surface
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.test.core.app.ApplicationProvider
import androidx.test.espresso.Espresso
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.serialization.json.Json
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test

class MeshOverviewTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

    private val meshes = listOf(
        """{"id":1,"name":"Buildmesh","path":"/src/buildmesh"}""",
        """{"id":2,"name":"Website with a long mesh name","path":"/src/website"}""",
        """{"id":3,"name":"Empty mesh","path":"/src/empty"}""",
    ).map { Json.parseToJsonElement(it).obj() }
    private val nodes = listOf(
        """{"id":11,"mesh_id":1,"name":"Buildmesh agent","status":"running"}""",
        """{"id":12,"mesh_id":1,"name":"Waiting agent","status":"awaiting_input"}""",
        """{"id":21,"mesh_id":2,"name":"Website agent","status":"ready"}""",
    ).map { Json.parseToJsonElement(it).obj() }

    private fun saveScreenshot(name: String) {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val screenshot = compose.onRoot().captureToImage().asAndroidBitmap()
        try {
            instrumentation.targetContext.cacheDir.resolve("$name.png").outputStream().use {
                assertTrue(screenshot.compress(Bitmap.CompressFormat.PNG, 100, it))
            }
        } finally { screenshot.recycle() }
    }

    @Test fun homeShowsSummaryStripSearchAndMeshSections() {
        compose.setContent { BuildmeshTheme {
            Surface(color = MeshColors.background) {
                Dashboard(RemoteState(meshes = meshes, nodes = nodes), 0, {}, {}, { _, _ -> }, { _, _ -> })
            }
        } }
        listOf("Need you", "Running", "All").forEach { compose.onNode(hasText(it) and isSelectable()).assertIsDisplayed() }
        compose.onNodeWithTag("agents-search").assertIsDisplayed()
        meshes.forEach { compose.onNodeWithText(it.text("path")).assertDoesNotExist() }
        compose.onNodeWithText("All meshes").assertDoesNotExist()
        compose.onNodeWithText("Search agents or branches").assertDoesNotExist()
        compose.onNodeWithText("Waiting for input").assertIsDisplayed()
        compose.onNodeWithText("Waiting agent").assertIsDisplayed()
        compose.onNodeWithText("Buildmesh agent").assertIsDisplayed()

        compose.onNodeWithTag("agents-search").performTextInput("Website")
        compose.waitForIdle()
        compose.onNodeWithText("Website agent").assertIsDisplayed()
        compose.onNodeWithText("Buildmesh agent").assertDoesNotExist()
        compose.onNodeWithText("Waiting agent").assertDoesNotExist()
        compose.onNodeWithTag("agents-search").performTextReplacement("zzz")
        compose.onNodeWithText("No agents match").assertIsDisplayed()
        compose.onNodeWithText("Try another search or filter.").assertIsDisplayed()
        compose.onNodeWithTag("agents-search").performTextReplacement("")

        compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasText("Website with a long mesh name"))
        val title = compose.onNodeWithText("Website with a long mesh name").fetchSemanticsNode().boundsInRoot
        val spawn = compose.onNodeWithContentDescription("Start a new agent in Website with a long mesh name with Mesh default").fetchSemanticsNode().boundsInRoot
        val menu = compose.onNodeWithContentDescription("More actions for Website with a long mesh name").fetchSemanticsNode().boundsInRoot
        assertTrue("Spawn sits beside the name", spawn.left >= title.right)
        assertTrue("Menu fits beside Spawn", menu.left >= spawn.right && menu.right <= compose.onRoot().fetchSemanticsNode().boundsInRoot.right)
        assertTrue("Spawn keeps a 48dp touch target", spawn.width >= 48 * compose.density.density && spawn.height >= 48 * compose.density.density)
        assertTrue("Menu keeps a 48dp touch target", menu.width >= 48 * compose.density.density && menu.height >= 48 * compose.density.density)
        saveScreenshot("mesh-overview")
    }

    @Test fun attentionFilterShowsNothingNeedsYouWhenCalm() {
        val running = nodes[0]
        compose.setContent { BuildmeshTheme {
            Surface(color = MeshColors.background) {
                Dashboard(RemoteState(meshes = listOf(meshes[0]), nodes = listOf(running)), 0, {}, {}, { _, _ -> }, { _, _ -> })
            }
        } }
        compose.onNodeWithText("Buildmesh agent").assertIsDisplayed()
        compose.onNodeWithText("Need you").performClick()
        compose.onNodeWithText("Nothing needs you right now").assertIsDisplayed()
        compose.onNodeWithText("New requests and problems appear here as they arrive.").assertIsDisplayed()
        compose.onNodeWithText("Buildmesh agent").assertDoesNotExist()
        compose.onNodeWithText("All").performClick()
        compose.onNodeWithText("Buildmesh agent").assertIsDisplayed()
    }

    @Test fun emptyMeshesShowSharedCenterNote() {
        compose.setContent { BuildmeshTheme {
            Surface(color = MeshColors.background) {
                Dashboard(RemoteState(meshes = emptyList(), nodes = emptyList(), loaded = true), 0, {}, {}, { _, _ -> }, { _, _ -> })
            }
        } }
        compose.onNodeWithText("No meshes yet").assertIsDisplayed()
        compose.onNodeWithText("Add a repository in the desktop app and its meshes appear here.").assertIsDisplayed()
    }

    @Test fun phoneHomeMeshActionsSheetOpensResourcesForAnEmptyMesh() {
        val terminalProviders = Json.parseToJsonElement("""[{"id":"terminal","harness_id":"terminal","label":"Terminal","capabilities":{"supports_prefill":false}}]""").objects()
        val opened = mutableListOf<Pair<Long, String>>()
        compose.setContent { BuildmeshTheme {
            Surface(color = MeshColors.background) {
                Dashboard(RemoteState(meshes = meshes, nodes = nodes, providers = terminalProviders), 0, {}, {},
                    { id, target -> opened += id to target }, { id, option -> opened += id to option })
            }
        } }
        compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasText("Empty mesh"))
        compose.onNodeWithText("No agents yet").assertIsDisplayed()
        compose.onNodeWithContentDescription("More actions for Empty mesh").performScrollTo().performClick()
        compose.onNodeWithText("New blank node").performClick()
        compose.onNodeWithContentDescription("More actions for Empty mesh").performClick()
        compose.onNodeWithText("Channel").performClick()
        compose.onNodeWithContentDescription("More actions for Empty mesh").performClick()
        compose.onNodeWithText("Pull requests").performClick()
        compose.onNodeWithContentDescription("More actions for Empty mesh").performClick()
        compose.onNodeWithText("Archive").performClick()
        compose.onNodeWithContentDescription("More actions for Empty mesh").performClick()
        compose.onNodeWithText("GitHub Issues").performClick()
        compose.runOnIdle {
            assertEquals(listOf(3L to "terminal", 3L to "chat", 3L to "pulls", 3L to "archive", 3L to "issues"), opened)
        }
    }

    @Test fun overviewUsesDesktopBandsAndReordersAfterArchiveAndClose() {
        val savedOrder = listOf(meshes[2], meshes[1], meshes[0])
        val archived = Json.parseToJsonElement("""{"id":31,"mesh_id":3,"name":"Archived agent","status":"archived"}""").obj()
        val state = mutableStateOf(RemoteState(meshes = savedOrder, nodes = nodes + archived))
        compose.setContent { BuildmeshTheme {
            Surface(color = MeshColors.background) {
                Dashboard(state.value, 0, {}, {}, { _, _ -> }, { _, _ -> })
            }
        } }
        val idByName = meshes.associate { it.text("name") to it.number("id") }
        fun assertOrder(names: List<String>) {
            compose.onNode(hasScrollToIndexAction())
                .performScrollToNode(hasTestTag("mesh-heading-${idByName.getValue(names.last())}"))
            val tops = names.map {
                compose.onNodeWithTag("mesh-heading-${idByName.getValue(it)}").fetchSemanticsNode().boundsInRoot.top
            }
            assertTrue("Expected mesh order: $names", tops.zipWithNext().all { (a, b) -> a < b })
        }
        assertOrder(listOf("Website with a long mesh name", "Buildmesh", "Empty mesh"))
        compose.runOnIdle {
            state.value = state.value.copy(nodes = listOf(nodes[0], nodes[1], archived,
                Json.parseToJsonElement("""{"id":21,"mesh_id":2,"name":"Website agent","status":"archived"}""").obj()))
        }
        assertOrder(listOf("Buildmesh", "Empty mesh", "Website with a long mesh name"))
        compose.runOnIdle { state.value = state.value.copy(nodes = listOf(archived)) }
        assertOrder(listOf("Empty mesh", "Website with a long mesh name", "Buildmesh"))
    }

    @Test fun homeSearchNarrowsAgentsAndOpeningOneReturnsToHome() {
        val app = ApplicationProvider.getApplicationContext<Application>()
        val store = SessionStore(app)
        store.clear()
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
                    "/api/session" -> MockResponse().setResponseCode(204)
                    "/api/meshes" -> MockResponse().setBody(meshes.toString())
                    "/api/nodes" -> MockResponse().setBody(nodes.toString())
                    else -> MockResponse().setBody("[]")
                }
            }
            server.start(java.net.InetAddress.getByName("127.0.0.1"), 0)
            store.save(DeviceSession(server.url("/").toString(), null, "bm_session=test; Path=/; HttpOnly"))
            lateinit var vm: BuildmeshViewModel
            compose.runOnUiThread { vm = BuildmeshViewModel(app) }
            try {
                compose.setContent { BuildmeshTheme { BuildmeshApp(vm) } }
                compose.waitUntil(10000) { !vm.state.value.restoring }
                compose.runOnUiThread { vm.resume() }
                compose.waitUntil(10000) { vm.state.value.meshes.size == 3 }
                compose.runOnUiThread { vm.pause() }
                compose.onNodeWithTag("agents-search").performTextInput("Website")
                compose.waitForIdle()
                compose.onNodeWithText("Website agent").assertIsDisplayed()
                compose.onNodeWithText("Buildmesh agent").assertDoesNotExist()
                compose.onNodeWithText("Waiting agent").assertDoesNotExist()
                saveScreenshot("agents-search")
                compose.onNodeWithText("Website agent").performClick()
                compose.onNodeWithText("Open terminal").performScrollTo().assertIsDisplayed()
                compose.onNodeWithContentDescription("Back").performClick()
                compose.onNodeWithText("Buildmesh agent").assertDoesNotExist()
                compose.onNodeWithContentDescription("Clear search").performClick()
                compose.onNodeWithText("Buildmesh agent").assertIsDisplayed()
                compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasText("Empty mesh"))
                compose.onNodeWithText("Empty mesh").assertExists()
            } finally {
                compose.runOnUiThread { vm.forget() }
                store.clear()
            }
        }
    }

    private val providers = Json.parseToJsonElement("""[
        {"id":"terminal","label":"Terminal","resumable":false,"capabilities":{"supports_prefill":false}},
        {"id":"launch/saved","label":"Saved agent","resumable":true,"capabilities":{"supports_prefill":true},"configuration":{"id":"launch/saved","spawn_option_id":"claude","name":"Saved agent"}},
        {"id":"claude","label":"Claude Code","resumable":true,"capabilities":{"supports_prefill":true}},
        {"id":"missing","label":"Unavailable agent","unavailable_reason":"Missing executable","resumable":true,"capabilities":{"supports_prefill":true}}
    ]""").objects()

    @Test fun meshSpawnButtonOpensCaptureWithTheMeshAndChosenLaunch() {
        val pinned = Json.parseToJsonElement("""{"id":4,"name":"Pinned","path":"/src/pinned","default_provider":"claude"}""").obj()
        val opened = mutableListOf<Pair<Long, String>>()
        compose.setContent { BuildmeshTheme {
            Surface(color = MeshColors.background) {
                Dashboard(RemoteState(meshes = listOf(meshes[0], pinned), nodes = nodes, providers = providers), 0, {}, {}, { _, _ -> },
                    { id, option -> opened += id to option })
            }
        } }
        compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasContentDescription("Start a new agent in Buildmesh with Mesh default"))
        compose.onNodeWithContentDescription("Start a new agent in Buildmesh with Mesh default").performClick()
        compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasContentDescription("Choose how to start a new agent in Buildmesh"))
        compose.onNodeWithContentDescription("Choose how to start a new agent in Buildmesh").performClick()
        compose.onNodeWithText("Unavailable agent").assertExists()
        compose.onNode(hasText("Terminal") and hasClickAction()).performClick()
        compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasContentDescription("Start a new agent in Pinned with Claude Code"))
        compose.onNodeWithContentDescription("Start a new agent in Pinned with Claude Code").performClick()
        compose.runOnIdle { assertEquals(listOf(1L to "", 1L to "terminal", 4L to ""), opened) }
    }

    @Test fun theOverviewSpawnMenuLandsOnCapturePrefilled() {
        val app = ApplicationProvider.getApplicationContext<Application>()
        val store = SessionStore(app)
        store.clear()
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
                    "/api/session" -> MockResponse().setResponseCode(204)
                    "/api/meshes" -> MockResponse().setBody(meshes.toString())
                    "/api/nodes" -> MockResponse().setBody(nodes.toString())
                    "/api/providers" -> MockResponse().setBody(providers.toString())
                    else -> MockResponse().setBody("[]")
                }
            }
            server.start(java.net.InetAddress.getByName("127.0.0.1"), 0)
            store.save(DeviceSession(server.url("/").toString(), null, "bm_session=test; Path=/; HttpOnly"))
            lateinit var vm: BuildmeshViewModel
            compose.runOnUiThread { vm = BuildmeshViewModel(app) }
            try {
                compose.setContent { BuildmeshTheme { BuildmeshApp(vm) } }
                compose.waitUntil(10000) { !vm.state.value.restoring }
                compose.runOnUiThread { vm.resume() }
                compose.waitUntil(10000) { vm.state.value.meshes.size == 3 && vm.state.value.providers.isNotEmpty() }
                compose.runOnUiThread { vm.pause() }
                compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasContentDescription("Choose how to start a new agent in Website with a long mesh name"))
                compose.onNodeWithContentDescription("Choose how to start a new agent in Website with a long mesh name").performClick()
                compose.onNodeWithText("Saved agent").performClick()
                compose.onNodeWithText("Start something").assertIsDisplayed()
                compose.onNode(hasText("Capture") and hasAnyAncestor(hasTestTag("bottom-navigation"))).assertIsSelected()
                compose.onNodeWithText("Mesh: Website with a long mesh name").performScrollTo().assertIsDisplayed()
                compose.onNodeWithContentDescription("Launch configuration: Saved agent").performScrollTo().assertIsDisplayed()
                saveScreenshot("capture-prefilled")
                Espresso.pressBack()
                compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasContentDescription("Start a new agent in Buildmesh with Mesh default"))
                compose.onNodeWithContentDescription("Start a new agent in Buildmesh with Mesh default").performClick()
                compose.onNodeWithText("Mesh: Buildmesh").performScrollTo().assertIsDisplayed()
                compose.onNodeWithContentDescription("Launch configuration: Mesh default").performScrollTo().assertIsDisplayed()
            } finally {
                compose.runOnUiThread { vm.forget() }
                store.clear()
            }
        }
    }

    @Test fun homeFiltersNarrowToNeedYouAndRunning() {
        compose.setContent { BuildmeshTheme {
            Surface(color = MeshColors.background) {
                Dashboard(RemoteState(meshes = meshes, nodes = nodes), 0, {}, {}, { _, _ -> }, { _, _ -> })
            }
        } }
        compose.onNodeWithText("Need you").performClick()
        compose.onNodeWithText("Waiting for input").assertIsDisplayed()
        compose.onNodeWithText("Buildmesh agent").assertDoesNotExist()
        compose.onNodeWithText("Website agent").assertDoesNotExist()
        compose.onNodeWithText("Running").performClick()
        compose.onNodeWithText("Buildmesh agent").assertIsDisplayed()
        compose.onNodeWithText("Waiting agent").assertDoesNotExist()
        compose.onNodeWithText("Website agent").assertDoesNotExist()
        compose.onNodeWithText("All").performClick()
        compose.onNodeWithText("Waiting agent").assertIsDisplayed()
    }

    private val waitingPermission = Json.parseToJsonElement("""
        {"id":12,"mesh_id":2,"name":"Waiting agent","branch":"task","status":"awaiting_input",
         "lifecycle":{"kind":"permission_requested","status":"awaiting_input","timestamp":"2026-10-26T10:00:00Z",
                      "message":"Run the failing test?",
                      "semantic_turn":{"kind":"permission_request","description":"Run the failing test?"},
                      "request":{"choices":[]}}}
    """).obj()
    private val waitingQuestion = Json.parseToJsonElement("""
        {"id":13,"mesh_id":2,"name":"Asking agent","branch":"task","status":"awaiting_input",
         "lifecycle":{"kind":"question_requested","status":"awaiting_input","timestamp":"2026-10-26T10:05:00Z",
                      "message":"Deploy where?",
                      "request":{"choices":["Staging","Production"]}}}
    """).obj()

    @Test fun waitingAgentsArePinnedWithOneTapApproval() {
        var answered: Pair<Long, String>? = null
        var opened = 0L
        compose.setContent { BuildmeshTheme {
            Surface(color = MeshColors.background) {
                Dashboard(RemoteState(meshes = listOf(meshes[1]), nodes = listOf(waitingPermission)), 2, {}, { opened = it }, { _, _ -> }, { _, _ -> })
                { id, sequence, onDone -> answered = id to sequence; onDone(true); true }
            }
        } }
        compose.onNodeWithText("Waiting for input").assertIsDisplayed()
        compose.onAllNodesWithText("Run the failing test?").assertCountEquals(1)
        compose.onAllNodesWithText("Waiting agent").assertCountEquals(1)
        compose.onAllNodesWithText("Website with a long mesh name · task").assertCountEquals(1)
        compose.onNodeWithText("Allow (Y)").performClick()
        compose.runOnIdle { assertEquals(12L to "y\r", answered) }
        compose.onNodeWithText("Approved ✓").assertIsDisplayed()
        compose.onNodeWithText("Allow (Y)").assertDoesNotExist()
        compose.onNodeWithText("Reject (N)").assertIsNotEnabled()
        saveScreenshot("attention-deck")
    }

    @Test fun aReplyThatNeverReachedTheDesktopReEnablesTheApprovalPair() {
        var answered: Pair<Long, String>? = null
        compose.setContent { BuildmeshTheme {
            Surface(color = MeshColors.background) {
                Dashboard(RemoteState(meshes = listOf(meshes[1]), nodes = listOf(waitingPermission)), 2, {}, {}, { _, _ -> }, { _, _ -> })
                { id, sequence, onDone -> answered = id to sequence; onDone(false); true }
            }
        } }
        compose.onNodeWithText("Allow (Y)").performClick()
        compose.runOnIdle { assertEquals(12L to "y\r", answered) }
        compose.onNodeWithText("Sending…").assertDoesNotExist()
        compose.onNodeWithText("Allow (Y)").assertIsEnabled()
        compose.onNodeWithText("Reject (N)").assertIsEnabled()
    }

    @Test fun aQuestionOffersTappableAnswersThatPrefillRatherThanAKeystroke() {
        var opened = 0L
        var chosen: Pair<Long, String>? = null
        var answered = 0
        compose.setContent { BuildmeshTheme {
            Surface(color = MeshColors.background) {
                Dashboard(RemoteState(meshes = listOf(meshes[1]), nodes = listOf(waitingQuestion)), 2, {}, { opened = it }, { _, _ -> }, { _, _ -> },
                    onChoose = { id, choice -> chosen = id to choice }) { _, _, _ -> answered++; true }
            }
        } }
        compose.onNodeWithText("Deploy where?").assertIsDisplayed()
        compose.onNodeWithText("Staging").assertIsDisplayed()
        compose.onNodeWithText("Production").assertIsDisplayed()
        compose.onNodeWithText("Allow (Y)").assertDoesNotExist()
        compose.onNodeWithText("Staging").performClick()
        compose.runOnIdle {
            assertEquals(13L to "Staging", chosen)
            assertEquals(0L, opened)
            assertEquals(0, answered)
        }
        compose.onNodeWithText("Open to answer").performClick()
        compose.runOnIdle { assertEquals(13L, opened) }
    }

    @Test fun theDeckDoesNotDuplicateTheWorkTabRows() {
        compose.setContent { BuildmeshTheme {
            Surface(color = MeshColors.background) {
                Dashboard(RemoteState(meshes = listOf(meshes[1]), nodes = listOf(waitingPermission)), 2, {}, {}, { _, _ -> }, { _, _ -> }) { _, _, _ -> true }
            }
        } }
        compose.onNodeWithText("Waiting for input").assertIsDisplayed()
        compose.onAllNodesWithText("Waiting agent").assertCountEquals(1)
    }

    @Test fun splitDashboardShowsTheMeshListBesideTheSelectedMesh() {
        val selected = mutableStateOf(0L)
        compose.setContent { BuildmeshTheme {
            Surface(color = MeshColors.background) {
                Dashboard(RemoteState(meshes = meshes, nodes = nodes), selected.value,
                    { selected.value = it }, {}, { _, _ -> }, { _, _ -> }, split = true)
            }
        } }
        fun card(name: String) = compose.onNode(hasText(name) and hasAnyAncestor(hasTestTag("mesh-directory")))
        card("All meshes").assertIsSelected()
        compose.onNodeWithText("Buildmesh agent").assertExists()
        compose.onNodeWithText("Website agent").assertExists()
        card("Buildmesh").performClick()
        card("Buildmesh").assertIsSelected()
        card("Empty mesh").assertIsDisplayed()
        compose.onNodeWithText("Buildmesh agent").assertIsDisplayed()
        compose.onNodeWithText("Website agent").assertDoesNotExist()
        card("All meshes").performClick()
        compose.onNodeWithText("Website agent").assertExists()
    }

    @Test fun manyDotsWrapInsideTheMeshDirectoryCard() {
        val manyNodes = (1..150).map { id ->
            Json.parseToJsonElement("""{"id":$id,"mesh_id":2,"name":"Agent $id","status":"running"}""").obj()
        }
        compose.setContent { BuildmeshTheme {
            Surface(color = MeshColors.background) {
                Dashboard(RemoteState(meshes = listOf(meshes[1]), nodes = manyNodes), 0, {}, {}, { _, _ -> }, { _, _ -> }, split = true)
            }
        } }
        val title = compose.onNode(hasText("Website with a long mesh name") and hasAnyAncestor(hasTestTag("mesh-directory"))).assertHasClickAction()
        val summary = compose.onNodeWithContentDescription("150 agents: " + List(150) { "Running" }.joinToString(", "), useUnmergedTree = true)
        summary.assertIsDisplayed()
        val titleBounds = title.fetchSemanticsNode().boundsInRoot
        val summaryBounds = summary.fetchSemanticsNode().boundsInRoot
        assertTrue("Dots wrap to multiple lines", summaryBounds.height > 20 * compose.density.density)
        assertTrue(summaryBounds.left >= titleBounds.left)
        assertTrue(summaryBounds.right <= titleBounds.right)
        compose.onNode(hasText("150") and hasAnyAncestor(hasTestTag("mesh-directory")), useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithContentDescription("Choose how to start a new agent in Website with a long mesh name").assertIsDisplayed()
        saveScreenshot("mesh-many-dots")
    }
}
