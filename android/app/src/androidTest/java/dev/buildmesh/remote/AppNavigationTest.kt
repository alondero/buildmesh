package dev.buildmesh.remote

import android.app.Application
import android.content.Intent
import android.text.SpannableString
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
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
    @Volatile private var circuitRuns = "[]"
    private lateinit var viewModel: BuildmeshViewModel
    private var windowWidth by mutableStateOf<Dp?>(null)
    private var shared by mutableStateOf("")

    private fun withApp(density: Float? = null, height: Dp? = null, block: () -> Unit) {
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
                    "/api/circuit-runs" -> MockResponse().setBody(circuitRuns)
                    "/api/relay" -> MockResponse().setBody("""{"messages":[],"latestSeq":0}""")
                    "/api/relay/unread" -> MockResponse().setBody("""{"relay":0,"meshes":[]}""")
                    "/api/relay/rollup" -> MockResponse().setBody("""{"generatedAt":$now,"needsYou":[{"key":"node/11","meshId":1,"meshName":"Buildmesh","nodeId":11,"nodeName":"Buildmesh agent","signal":"input","text":"Ready for a decision","choices":[],"sinceMs":$now}],"stalled":[],"working":[],"active":[],"idle":[],"relayUnread":0}""")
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
                    CompositionLocalProvider(LocalDensity provides Density(density ?: LocalDensity.current.density, LocalDensity.current.fontScale)) {
                        Box((height?.let(Modifier::height) ?: Modifier).then(windowWidth?.let { Modifier.width(it) } ?: Modifier)) {
                            BuildmeshApp(vm, sharedText = shared, onSharedTextConsumed = { shared = "" })
                        }
                    }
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

    private fun densityFor(widthDp: Float) = compose.activity.resources.displayMetrics.widthPixels / widthDp
    private fun wideDensity() = densityFor(720f)
    private fun meshCard(name: String) = compose.onNode(hasText(name) and hasAnyAncestor(hasTestTag("mesh-directory")))
    private fun awaitText(text: String) = compose.waitUntil(10000) { compose.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty() }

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

    @Test fun aPhoneOffersFourPeerDestinationsAndNoTabsThatDoNothing() {
        withApp {
            compose.onNodeWithTag("bottom-navigation").assertIsDisplayed()
            compose.onNodeWithTag("navigation-rail").assertDoesNotExist()
            listOf("Agents", "Relay", "Capture", "Usage").forEach {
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

    @Test fun relayCountsWhatNeedsYouAndBackReturnsToIt() {
        withApp {
            val bar = hasAnyAncestor(hasTestTag("bottom-navigation"))
            compose.waitUntil(10000) { viewModel.relay.state.value.needsYou == 1 && viewModel.relay.state.value.loaded }
            compose.onNode(hasText("Relay") and bar).performClick()
            compose.onNode(hasText("Relay") and bar).assertIsSelected()
            compose.onNodeWithContentDescription("1 node needs you", useUnmergedTree = true).assertIsDisplayed()
            compose.onNodeWithText("Ready for a decision").assertIsDisplayed()
            compose.onNodeWithText("Nothing has happened yet").assertIsDisplayed()
            saveScreenshot("relay-phone")
            compose.onNodeWithText("Open node").performClick()
            compose.onNodeWithText("Open terminal").performScrollTo().assertIsDisplayed()
            compose.onNodeWithTag("bottom-navigation").assertDoesNotExist()
            compose.onNodeWithContentDescription("Back").performClick()
            compose.onNode(hasText("Relay") and bar).assertIsSelected()
            Espresso.pressBack()
            compose.onNode(hasText("Agents") and bar).assertIsSelected()
            compose.onNodeWithText("Buildmesh agent").performClick()
            compose.onNodeWithContentDescription("Back").performClick()
            compose.onNode(hasText("Agents") and bar).assertIsSelected()
        }
    }

    @Test fun agentsOpenedFromRelayGoesBackToRelayUntilADestinationIsChosen() {
        withApp {
            val bar = hasAnyAncestor(hasTestTag("bottom-navigation"))
            fun openWebsite() {
                compose.onNode(hasText("Relay") and bar).performClick()
                compose.onNodeWithTag("relay-composer").performTextInput("/open @Website")
                compose.onNodeWithText("Send").performClick()
                compose.onNode(hasText("Agents") and bar).assertIsSelected()
                Espresso.closeSoftKeyboard()
            }
            openWebsite()
            compose.onNodeWithText("Website agent").performClick()
            compose.onNodeWithContentDescription("Back").performClick()
            compose.onNode(hasText("Agents") and bar).assertIsSelected()
            Espresso.pressBack()
            compose.onNode(hasText("Relay") and bar).assertIsSelected()
            openWebsite()
            compose.onNode(hasText("Agents") and bar).performClick()
            compose.runOnIdle { assertFalse(compose.activity.onBackPressedDispatcher.hasEnabledCallbacks()) }
        }
    }

    @Test fun aSpawnCommandFillsCaptureOnceAndNeverReplacesAnUnsentPrompt() {
        withApp {
            val bar = hasAnyAncestor(hasTestTag("bottom-navigation"))
            compose.runOnUiThread { viewModel.saveDraft("capture", "") }
            compose.onNode(hasText("Relay") and bar).performClick()
            compose.onNodeWithTag("relay-composer").performTextInput("/spawn @Website fix the header")
            compose.onNodeWithText("Send").performClick()
            compose.onNodeWithText("Mesh: Website").assertIsDisplayed()
            compose.onNodeWithText("fix the header").assertExists()
            Espresso.closeSoftKeyboard()
            Espresso.pressBack()
            compose.onNode(hasText("Relay") and bar).assertIsSelected()
            compose.onNodeWithTag("relay-composer").performTextInput("/spawn @Website another")
            compose.onNodeWithText("Send").performClick()
            compose.onNodeWithText("Capture already holds an unsent prompt. Send or clear it first.").assertIsDisplayed()
            compose.runOnUiThread { viewModel.saveDraft("capture", ""); viewModel.relay.writeDraft("") }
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
            listOf("Agents", "Relay", "Capture", "Usage").forEach {
                compose.onNode(hasText(it) and hasAnyAncestor(hasTestTag("navigation-rail"))).assertIsDisplayed()
            }
            compose.onNodeWithText("Buildmesh agent").assertIsDisplayed()
            compose.onNodeWithText("Website agent").assertIsDisplayed()
            meshCard("Buildmesh").performClick()
            compose.onNodeWithText("Buildmesh agent").assertIsDisplayed()
            meshCard("Website").assertIsDisplayed()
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

    @Test fun aLargeWindowKeepsTheAgentListBesideTheOpenedAgent() {
        withApp(density = densityFor(900f)) {
            fun row(name: String) = compose.onNode(hasText(name) and hasClickAction() and hasAnyAncestor(hasTestTag("agent-list-pane")))
            compose.onNodeWithTag("agent-list-pane").assertDoesNotExist()
            compose.onNode(hasText("Buildmesh agent") and hasClickAction()).performClick()
            row("Buildmesh agent").assertIsSelected()
            compose.onNodeWithTag("navigation-rail").assertIsDisplayed()
            compose.onNodeWithText("Open terminal").performClick()
            row("Website agent").performClick()
            row("Website agent").assertIsSelected()
            compose.onNodeWithText("Open terminal").assertIsDisplayed()
            compose.onNodeWithContentDescription("Back").performClick()
            compose.onNodeWithTag("mesh-directory").assertIsDisplayed()
        }
    }

    @Test fun aSidewaysPhoneShowsEveryTerminalKeyInsideTheWindow() {
        withApp(density = wideDensity(), height = 360.dp) {
            compose.onNode(hasText("Buildmesh agent") and hasClickAction()).performClick()
            compose.onNodeWithText("Open terminal").performScrollTo().performClick()
            listOf("Compose", "Esc", "Ctrl+C", "Shift", "Ctrl", "Tab", "↑", "Enter").forEach { compose.onNodeWithText(it).assertIsDisplayed() }
            compose.onNodeWithContentDescription("Terminal options").performClick()
            compose.onNodeWithText("Copy text…").assertIsDisplayed()
            compose.onNodeWithContentDescription("Larger terminal text").performClick()
            compose.onNodeWithText("Text size 14").assertIsDisplayed()
            compose.onNodeWithContentDescription("Smaller terminal text").performClick()
            compose.onNodeWithText("Text size 13").assertIsDisplayed()
        }
    }

    @Test fun holdingAnAgentOffersItsNextSteps() {
        withApp {
            compose.onNode(hasText("Buildmesh agent") and hasClickAction()).performTouchInput { longClick() }
            compose.onNodeWithText("Copy branch name").assertIsDisplayed()
            compose.onNodeWithText("Close agent").assertIsDisplayed()
            compose.onNodeWithText("Review changes").performClick()
            awaitText("Branch: gh3171-mobile-converge")
            compose.onNodeWithText("Changes").assertIsDisplayed()
        }
    }

    @Test fun sharedTextOpensCaptureUnderTheUnsentPrompt() {
        withApp {
            compose.runOnIdle {
                viewModel.saveDraft("capture", "Earlier idea")
                shared = "Fix https://example.com/bug"
            }
            awaitText("Start something")
            compose.onNodeWithText("Earlier idea", substring = true).assertIsDisplayed()
            compose.runOnIdle { assertEquals("Earlier idea\n\nFix https://example.com/bug", viewModel.draft("capture")) }
        }
    }

    @Test fun aShareIsReadOnceAndKeepsStyledText() {
        val share = Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_TEXT, SpannableString("Styled text"))
        assertEquals("Styled text", sharedPromptOf(share, restored = false))
        assertEquals("", sharedPromptOf(share, restored = true))
        assertEquals("", sharedPromptOf(Intent(share).addFlags(Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY), restored = false))
    }

    @Test fun backFindsTheListWhereItWasAndChoosingAgentsAgainReturnsToTheTop() {
        withApp(height = 340.dp) {
            compose.onAllNodes(hasScrollToNodeAction()).onFirst().performScrollToNode(hasText("Website agent"))
            compose.onNodeWithTag("agents-search").assertDoesNotExist()
            compose.onNode(hasText("Website agent") and hasClickAction()).performClick()
            compose.onNodeWithContentDescription("Back").performClick()
            compose.runOnIdle { viewModel.dismissError() }
            compose.onNodeWithText("Website agent").assertIsDisplayed()
            compose.onNodeWithTag("agents-search").assertDoesNotExist()
            compose.onNode(hasText("Agents") and hasAnyAncestor(hasTestTag("bottom-navigation"))).performClick()
            compose.onNodeWithTag("agents-search").assertIsDisplayed()
        }
    }

    @Test fun rotatingKeepsTheSearchAndTheListBesideAnAgentSharesIt() {
        windowWidth = 400.dp
        withApp(density = densityFor(900f)) {
            compose.onNodeWithTag("agents-search").performTextInput("Website")
            compose.onNodeWithText("Buildmesh agent").assertDoesNotExist()
            compose.runOnIdle { windowWidth = 700.dp }
            compose.onNodeWithTag("navigation-rail").assertIsDisplayed()
            compose.onNodeWithTag("agents-search").assertTextContains("Website")
            compose.onNodeWithText("Buildmesh agent").assertDoesNotExist()
            compose.runOnIdle { windowWidth = 900.dp }
            compose.onNode(hasText("Website agent") and hasClickAction()).performClick()
            compose.onNodeWithTag("agent-list-pane").assertIsDisplayed()
            compose.onNodeWithTag("agents-search").assertTextContains("Website")
        }
    }

    @Test fun aCloseConfirmationFromTheListPaneSurvivesFolding() {
        windowWidth = 900.dp
        withApp(density = densityFor(900f)) {
            compose.onNode(hasText("Buildmesh agent") and hasClickAction()).performClick()
            compose.onNode(hasText("Website agent") and hasAnyAncestor(hasTestTag("agent-list-pane")) and hasClickAction()).performTouchInput { longClick() }
            compose.onNodeWithText("Close agent").performClick()
            compose.onNodeWithText("Close Website agent?").assertIsDisplayed()
            compose.runOnIdle { windowWidth = 500.dp }
            compose.onNodeWithTag("agent-list-pane").assertDoesNotExist()
            compose.onNodeWithText("Close Website agent?").assertIsDisplayed()
            compose.onNodeWithText("Cancel").performClick()
            compose.onNodeWithText("Close Website agent?").assertDoesNotExist()
        }
    }

    @Test fun anOpenDialogSurvivesARotationAndTheRunMovingToItsOtherColumn() {
        circuitRuns = """[{"node_id":11,"run_id":7,"blueprint_name":"Team review","state":"running","step":null,"review":null,"needs_you":[{"kind":"unverified","step":{"node_id":"gate","role":"Reviewer","attempt":1,"status":"blocked"},"detail":null,"actions":["review_pass"],"starts_next_review":false,"ends_review":false,"review_again":false,"agent_node_id":null}],"revision":12}]"""
        windowWidth = 400.dp
        withApp(density = densityFor(900f)) {
            readWorkspace { it.circuitRuns.isNotEmpty() }
            compose.onAllNodes(hasText("Buildmesh agent") and hasClickAction()).onFirst().performClick()
            compose.onNodeWithText("Cancel run").performScrollTo().performClick()
            compose.onNodeWithText("Cancel this run?").assertIsDisplayed()
            compose.runOnIdle { windowWidth = 700.dp }
            compose.onNodeWithText("Cancel this run?").assertIsDisplayed()
            circuitRuns = """[{"node_id":11,"run_id":7,"blueprint_name":"Team review","state":"running","step":null,"review":null,"needs_you":[],"revision":12}]"""
            readWorkspace { state -> state.circuitRuns.single().needs_you.isEmpty() }
            compose.onNodeWithText("Cancel this run?").assertIsDisplayed()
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
