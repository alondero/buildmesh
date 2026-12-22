package dev.buildmesh.remote

import android.app.Application
import androidx.activity.ComponentActivity
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.unit.Density
import androidx.test.core.app.ApplicationProvider
import androidx.test.espresso.Espresso
import kotlinx.serialization.json.Json
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.mockwebserver.SocketPolicy
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Rule
import org.junit.Test

class AppNavigationTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

    private val meshes = listOf(
        """{"id":1,"name":"Buildmesh","path":"/src/buildmesh"}""",
        """{"id":2,"name":"Website","path":"/src/website"}""",
    ).map { Json.parseToJsonElement(it).obj() }
    private val nodes = listOf(
        """{"id":11,"mesh_id":1,"name":"Buildmesh agent","status":"running","provider":"claude","branch":"gh3171-mobile-converge"}""",
        """{"id":21,"mesh_id":2,"name":"Website agent","status":"ready","provider":"claude","branch":"main"}""",
    ).map { Json.parseToJsonElement(it).obj() }

    @Volatile private var desktopStopped = false
    @Volatile private var desktopRefuses = false
    private lateinit var viewModel: BuildmeshViewModel

    private fun withApp(density: Float? = null, block: () -> Unit) {
        val app = ApplicationProvider.getApplicationContext<Application>()
        val store = SessionStore(app)
        store.clear()
        MockWebServer().use { server ->
            val now = System.currentTimeMillis()
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.path.orEmpty().substringBefore("?")) {
                    in readRoutes.takeIf { desktopStopped }.orEmpty() -> MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST)
                    in readRoutes.takeIf { desktopRefuses }.orEmpty() -> MockResponse().setResponseCode(401)
                    "/api/session" -> MockResponse().setResponseCode(204)
                    "/api/meshes" -> MockResponse().setBody(meshes.toString())
                    "/api/nodes" -> MockResponse().setBody(nodes.toString())
                    "/api/nodes/11/glance" -> MockResponse().setBody("""{"status":"running","observed_at_ms":$now,"status_since_ms":${now - 180000},"session_started_at_ms":${now - 600000},"created_at_ms":${now - 700000},"transcript":{"last_prompt":"Converge the phone clients on one IA","last_message":"Updated the home list and node detail","message_after_prompt":true,"activity":[{"tool":"Read","target":"src/mobile/screens/NodeList.tsx"},{"tool":"Edit","target":"android/app/src/main/java/dev/buildmesh/remote/BuildmeshApp.kt"}],"tool_calls_since_prompt":6,"updated_at_ms":${now - 8000}}}""")
                    "/api/agents/11/git/branch" -> MockResponse().setBody("""{"branch":"gh3171-mobile-converge"}""")
                    "/api/meshes/1/pulls" -> MockResponse().setBody("""{"items":[],"completeness":{"returned":0,"pages_fetched":0,"complete":true,"incomplete_reason":null,"reported_total":0}}""")
                    else -> MockResponse().setBody("[]")
                }
            }
            server.start(java.net.InetAddress.getByName("127.0.0.1"), 0)
            store.save(DeviceSession(server.url("/").toString(), null, "bm_session=test; Path=/; HttpOnly"))
            lateinit var vm: BuildmeshViewModel
            compose.runOnUiThread { vm = BuildmeshViewModel(app); viewModel = vm }
            try {
                compose.setContent { BuildmeshTheme {
                    if (density == null) BuildmeshApp(vm)
                    else CompositionLocalProvider(LocalDensity provides Density(density, LocalDensity.current.fontScale)) { BuildmeshApp(vm) }
                } }
                compose.waitUntil(10000) { !vm.state.value.restoring }
                compose.runOnUiThread { vm.resume() }
                compose.waitUntil(10000) { vm.state.value.meshes.size == 2 && vm.state.value.nodes.size == 2 }
                compose.runOnUiThread { vm.pause() }
                block()
            } finally {
                compose.runOnUiThread { vm.forget() }
                store.clear()
            }
        }
    }

    private fun saveScreenshot(name: String) {
        val instrumentation = androidx.test.platform.app.InstrumentationRegistry.getInstrumentation()
        val image = instrumentation.uiAutomation.takeScreenshot()
        instrumentation.targetContext.cacheDir.resolve("$name.png").outputStream().use {
            image.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it)
        }
    }

    private fun wideDensity() = compose.activity.resources.displayMetrics.widthPixels / 720f

    private val readRoutes = setOf("/api/meshes", "/api/nodes", "/api/providers")

    private fun readWorkspace(until: (RemoteState) -> Boolean) {
        compose.runOnUiThread { viewModel.resume() }
        compose.waitUntil(15000) { until(viewModel.state.value) }
        compose.runOnUiThread { viewModel.pause() }
    }

    @Test fun aStoppedDesktopLeavesTheAgentsMarkedStaleUntilTheNextRead() {
        withApp {
            compose.onNodeWithTag("stale-workspace").assertDoesNotExist()
            desktopStopped = true
            readWorkspace { it.stale }
            compose.onNodeWithTag("stale-workspace").assertIsDisplayed().assertTextContains("Desktop unreachable · updated", substring = true)
            compose.onNodeWithText("Buildmesh agent").assertIsDisplayed()
            compose.runOnUiThread { viewModel.dismissError() }
            compose.waitForIdle()
            compose.onNodeWithTag("stale-workspace").assertIsDisplayed()
            compose.runOnIdle { assertEquals("", viewModel.state.value.error) }
            desktopStopped = false
            readWorkspace { !it.stale }
            compose.onNodeWithTag("stale-workspace").assertDoesNotExist()
        }
    }

    @Test fun aRevokedSessionOnAWorkspaceReadStillUnpairs() {
        withApp {
            desktopRefuses = true
            readWorkspace { !it.paired }
            compose.runOnIdle { assertFalse(viewModel.state.value.stale) }
        }
    }

    @Test fun eachAgentRowNamesItsProvider() {
        withApp {
            compose.onAllNodesWithTag("provider-mark", useUnmergedTree = true).assertCountEquals(2)
            compose.onNode(hasText("Buildmesh agent") and hasClickAction()).assert(hasContentDescription("claude", substring = true))
        }
    }

    @Test fun aPhoneOffersThreePeerDestinationsAndNoTabsThatDoNothing() {
        withApp {
            compose.onNodeWithTag("bottom-navigation").assertIsDisplayed()
            compose.onNodeWithTag("navigation-rail").assertDoesNotExist()
            listOf("Agents", "Capture", "Usage").forEach {
                compose.onNode(hasText(it) and hasAnyAncestor(hasTestTag("bottom-navigation"))).assertIsDisplayed()
            }
            listOf("Meshes", "Settings", "Overview", "Work", "New task").forEach {
                compose.onNodeWithText(it).assertDoesNotExist()
            }
            compose.onNodeWithContentDescription("New task").assertDoesNotExist()
            compose.onNode(hasText("Agents") and hasAnyAncestor(hasTestTag("bottom-navigation"))).assertIsSelected()
            saveScreenshot("navigation-phone")
        }
    }

    @Test fun homeListsAgentsAndOpeningOneHidesTheBarUntilBack() {
        withApp {
            compose.onNodeWithText("Buildmesh agent").assertIsDisplayed()
            compose.onNodeWithText("Website agent").assertIsDisplayed()
            saveScreenshot("home-phone")
            compose.onNodeWithText("Buildmesh agent").performClick()
            compose.onNodeWithText("Open terminal").performScrollTo().assertIsDisplayed()
            saveScreenshot("node-phone")
            compose.onNodeWithTag("bottom-navigation").assertDoesNotExist()
            compose.onNodeWithText("Open terminal").performScrollTo().performClick()
            compose.waitUntil(5000) { compose.onAllNodesWithText("Changes").fetchSemanticsNodes().isNotEmpty() }
            Thread.sleep(500)
            saveScreenshot("terminal-phone")
            compose.onNodeWithContentDescription("Back").performClick()
            compose.onNodeWithText("Open terminal").performScrollTo().assertIsDisplayed()
            compose.onNodeWithContentDescription("Back").performClick()
            compose.onNodeWithText("Buildmesh agent").assertIsDisplayed()
            compose.onNodeWithText("Website agent").assertIsDisplayed()
            compose.onNodeWithTag("bottom-navigation").assertIsDisplayed()
            compose.onNode(hasText("Agents") and hasAnyAncestor(hasTestTag("bottom-navigation"))).assertIsSelected()
        }
    }

    @Test fun settingsIsAStepFromTheHomeAppBarAndBackReturnsHome() {
        withApp {
            compose.onNodeWithContentDescription("Settings").performClick()
            compose.onNodeWithText("Paired desktop").assertIsDisplayed()
            compose.onNodeWithText("Appearance").assertExists()
            compose.onNodeWithText("Text size").assertExists()
            compose.onNodeWithText("Reduce motion").assertExists()
            compose.onNodeWithTag("bottom-navigation").assertDoesNotExist()
            compose.onNodeWithContentDescription("Back").performClick()
            compose.onNodeWithText("Buildmesh agent").assertIsDisplayed()
            compose.onNodeWithTag("bottom-navigation").assertIsDisplayed()
            compose.onNode(hasText("Agents") and hasAnyAncestor(hasTestTag("bottom-navigation"))).assertIsSelected()
        }
    }

    @Test fun usageAndCaptureAreDestinationsWhoseBackReturnsAgents() {
        withApp {
            val bar = hasAnyAncestor(hasTestTag("bottom-navigation"))
            compose.onNode(hasText("Usage") and bar).performClick()
            compose.onNode(hasText("Usage") and bar).assertIsSelected()
            compose.waitUntil(10000) {
                compose.onAllNodesWithText("No usage meters available").fetchSemanticsNodes().isNotEmpty()
            }
            compose.onNodeWithText("Buildmesh agent").assertDoesNotExist()
            compose.onNodeWithContentDescription("Back").assertDoesNotExist()
            compose.onNodeWithContentDescription("Settings").assertDoesNotExist()
            Espresso.pressBack()
            compose.onNodeWithText("Buildmesh agent").assertIsDisplayed()
            compose.onNode(hasText("Agents") and bar).assertIsSelected()

            compose.onNode(hasText("Capture") and bar).performClick()
            compose.onNodeWithText("Start something").assertIsDisplayed()
            compose.onNode(hasText("Capture") and bar).assertIsSelected()
            compose.onNodeWithTag("bottom-navigation").assertIsDisplayed()
            compose.onNodeWithContentDescription("Back").assertDoesNotExist()
            compose.onNodeWithContentDescription("Settings").assertDoesNotExist()
            Espresso.pressBack()
            compose.onNodeWithText("Buildmesh agent").assertIsDisplayed()
            compose.onNode(hasText("Agents") and bar).assertIsSelected()
        }
    }

    @Test fun aMeshNewAgentOpensCaptureOnThatMeshWithTheBar() {
        withApp {
            compose.onNodeWithContentDescription("Start a new agent in Website with Mesh default").performClick()
            compose.onNodeWithText("Mesh: Website").assertIsDisplayed()
            compose.onNode(hasText("Capture") and hasAnyAncestor(hasTestTag("bottom-navigation"))).assertIsSelected()
            compose.onNodeWithTag("bottom-navigation").assertIsDisplayed()
            Espresso.pressBack()
            compose.onNodeWithText("Website agent").assertIsDisplayed()
            compose.onNode(hasText("Agents") and hasAnyAncestor(hasTestTag("bottom-navigation"))).assertIsSelected()
        }
    }

    @Test fun aWideWindowSwapsTheBarForARailAndKeepsBothPanesOnScreen() {
        withApp(density = wideDensity()) {
            compose.onNodeWithTag("navigation-rail").assertIsDisplayed()
            compose.onNodeWithTag("bottom-navigation").assertDoesNotExist()
            listOf("Agents", "Capture", "Usage").forEach {
                compose.onNode(hasText(it) and hasAnyAncestor(hasTestTag("navigation-rail"))).assertIsDisplayed()
            }
            compose.onNodeWithText("Select a mesh to see its agents.").assertIsDisplayed()
            compose.onNodeWithText("Buildmesh agent").assertDoesNotExist()
            compose.onNodeWithText("Buildmesh").performClick()
            compose.onNodeWithText("Buildmesh agent").assertIsDisplayed()
            compose.onNodeWithText("Website").assertIsDisplayed()
            compose.onNodeWithText("Website agent").assertDoesNotExist()
            compose.onNodeWithContentDescription("Back").assertDoesNotExist()
            saveScreenshot("navigation-wide")
            compose.onNodeWithContentDescription("More actions for Buildmesh").performClick()
            compose.onNodeWithText("GitHub Issues").performClick()
            compose.onNodeWithContentDescription("Back").performClick()
            compose.onNodeWithText("Buildmesh agent").assertIsDisplayed()
            compose.onNodeWithTag("navigation-rail").assertIsDisplayed()
        }
    }

    @Test fun wideDestinationsSwitchWithoutLeavingTheRail() {
        withApp(density = wideDensity()) {
            val rail = hasAnyAncestor(hasTestTag("navigation-rail"))
            compose.onNode(hasText("Usage") and rail).performClick()
            compose.onNode(hasText("Usage") and rail).assertIsSelected()
            compose.waitUntil(10000) {
                compose.onAllNodesWithText("No usage meters available").fetchSemanticsNodes().isNotEmpty()
            }
            compose.onNodeWithTag("navigation-rail").assertIsDisplayed()
            compose.onNode(hasText("Capture") and rail).performClick()
            compose.onNodeWithText("Start something").assertIsDisplayed()
            compose.onNode(hasText("Capture") and rail).assertIsSelected()
            compose.onNodeWithTag("navigation-rail").assertIsDisplayed()
            compose.onNode(hasText("Agents") and rail).performClick()
            compose.onNode(hasText("Agents") and rail).assertIsSelected()
            compose.onNodeWithText("Buildmesh agent").assertIsDisplayed()
        }
    }

    @Test fun searchOpensJumpAndBackReturnsToThePreviousScreen() {
        withApp {
            compose.onNodeWithContentDescription("Jump to mesh, issue, pull request or agent").performClick()
            compose.onNodeWithText("Jump to").assertIsDisplayed()
            compose.onNodeWithTag("bottom-navigation").assertDoesNotExist()
            compose.onNodeWithContentDescription("Back").performClick()
            compose.onNodeWithTag("bottom-navigation").assertIsDisplayed()
        }
    }
}
