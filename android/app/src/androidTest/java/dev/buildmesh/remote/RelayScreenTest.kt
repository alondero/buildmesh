package dev.buildmesh.remote

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Surface
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.getBoundsInRoot
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isPopup
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class RelayScreenTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

    private class FakeBackend : RelayBackend {
        var page = readRelayStream(MobileWireFixtures.body("relay_stream"))
        var rollup = readFleetRollup(MobileWireFixtures.body("relay_rollup"))
        var task: JsonObject? = null
        val sent = mutableListOf<Pair<String, List<RelayTarget>>>()
        val answered = mutableListOf<Boolean>()

        override suspend fun relayStream(after: Long) = if (after == 0L) page else RelayStreamPage(emptyList(), after)
        override suspend fun relayRollup() = rollup
        override suspend fun channelCursors() = emptyMap<Long, Long>()
        override suspend fun markRead(readAt: Long, meshId: Long?) = Unit
        override suspend fun sendRelay(text: String, targets: List<RelayTarget>): RoomSendOutcome {
            sent += text to targets
            return RoomSendOutcome(emptyList(), null)
        }
        override suspend fun companionTask() = task
        override suspend fun cancelCompanion(id: String) { task = null }
        override suspend fun respondCompanion(id: String, revision: Long, approved: Boolean) {
            answered += approved
            task = null
        }
    }

    private class MemoryPreferences : RelayPreferences {
        private val saved = mutableMapOf<String, String>()
        override fun relayPreference(key: String) = saved[key].orEmpty()
        override fun saveRelayPreference(key: String, value: String) { saved[key] = value }
    }

    private val scope = CoroutineScope(Dispatchers.Main + SupervisorJob())
    private val backend = FakeBackend()
    private val relay = RelayController(scope, { backend }, MemoryPreferences(), {})
    private val meshes = Json.parseToJsonElement("""[{"id":3,"name":"Buildmesh"},{"id":4,"name":"Website"}]""").objects()
    private val nodes = Json.parseToJsonElement(
        """[{"id":17,"mesh_id":3,"name":"Created agent","status":"awaiting_input","provider":"claude"},
            {"id":18,"mesh_id":3,"name":"Second agent","status":"running","provider":"codex"}]""",
    ).objects()
    private val opened = mutableListOf<String>()

    @After fun stop() = scope.cancel()

    private fun show(fontScale: Float = 1f, width: Dp = 360.dp, layout: WindowLayout = WindowLayout()) {
        compose.runOnUiThread { relay.load() }
        compose.setContent {
            BuildmeshTheme {
                val widthPx = compose.activity.resources.displayMetrics.widthPixels
                CompositionLocalProvider(LocalDensity provides Density(widthPx / width.value, fontScale), LocalWindowLayout provides layout) {
                    Surface(color = MeshColors.background, modifier = Modifier.size(width, 720.dp).testTag("phone")) {
                        RelayScreen(
                            relay, routingWorld(meshes, nodes), RelayPlaces(meshes, nodes, emptyList()),
                            RelayLinks({ opened += "node $it" }, { opened += "changes $it" }, { opened += "channel $it" }, { link, id -> opened += "$link $id" }),
                        ) { "" }
                    }
                }
            }
        }
        compose.waitUntil(5000) { relay.state.value.loaded && relay.state.value.rollup != null }
        compose.waitForIdle()
    }

    @Test fun theTimelineStartsAfterTheHinge() {
        val layout = windowLayout(880.dp, 720.dp, Hinge(400.dp, 430.dp))
        show(width = 800.dp, layout = layout)
        val overview = compose.onNodeWithTag("relay-overview").getBoundsInRoot()
        val timeline = compose.onNodeWithTag("relay-timeline").getBoundsInRoot()
        assertTrue("$overview", overview.right <= 321.dp)
        assertTrue("$timeline", timeline.left >= 349.dp)
    }

    @Test fun anOfferedAnswerIsDraftedAndSentOnlyWhenTold() {
        show()
        compose.onNodeWithText("New parser").performScrollTo().performClick()
        compose.onNodeWithTag("relay-composer").assertTextContains("@Buildmesh/Created agent New parser")
        compose.onNodeWithTag("relay-composer-hint").assertTextContains("Sends directly to Buildmesh / Created agent")
        compose.runOnIdle { assertEquals(emptyList<Any>(), backend.sent) }
        compose.onNodeWithText("Send").performClick()
        compose.waitUntil(5000) { backend.sent.isNotEmpty() }
        assertEquals("New parser" to listOf(RelayTarget(3, 17)), backend.sent.single())
        compose.onNodeWithText("Send").assertIsNotEnabled()
    }

    @Test fun theTimelineFiltersAndOffersEverythingBack() {
        show()
        compose.onNodeWithTag("relay-row-companion/1").assertIsDisplayed()
        compose.onNodeWithText("Merged").performScrollTo().performClick()
        compose.onNodeWithText("Nothing matches these filters.").assertIsDisplayed()
        compose.onNodeWithText("Show everything").performClick()
        compose.onNodeWithTag("relay-row-companion/1").assertIsDisplayed()
    }

    @Test fun oneMeshCanBeShownAndClearedFromItsChip() {
        show()
        compose.onNodeWithContentDescription("Relay view options").performClick()
        compose.onNodeWithText("All Meshes").assertIsDisplayed()
        compose.onNode(hasText("Buildmesh") and hasClickAction() and hasAnyAncestor(isPopup())).performClick()
        compose.waitUntil(5000) { relay.state.value.view.meshFilter == 3L }
        compose.onNodeWithTag("relay-row-companion/1").assertDoesNotExist()
        compose.onNodeWithContentDescription("Show all Meshes", substring = true).performScrollTo().performClick()
        compose.waitUntil(5000) { relay.state.value.view.meshFilter == null }
        compose.onNodeWithTag("relay-row-companion/1").assertIsDisplayed()
    }

    @Test fun aWaitingActionIsConfirmedFromItsCard() {
        val task = MobileWireFixtures.obj("companion_task")
        backend.task = task
        backend.page = backend.page.copy(messages = backend.page.messages.map { entry ->
            entry.message.action?.let { entry.copy(message = entry.message.copy(action = it.copy(state = "proposed"))) } ?: entry
        }.filter { it.category == "action" })
        show()
        compose.onNodeWithText("Needs your confirmation").performScrollTo().assertIsDisplayed()
        compose.onNodeWithTag("relay-companion-busy").assertIsDisplayed()
        compose.onNodeWithText("Confirm").performScrollTo().performClick()
        compose.waitUntil(5000) { backend.answered == listOf(true) && !relay.state.value.companionBusy }
        compose.onNodeWithText("Not run").assertExists()
    }

    @Test fun aTableIsReadRowByRowWithItsColumnsLinedUp() {
        val last = backend.page.messages.last()
        val table = "| Job | State |\n|---|---|\n| **Scan everything** | due at 19:20 |\n| Pair | playing |"
        backend.page = backend.page.copy(messages = listOf(last.copy(message = last.message.copy(text = table))))
        show()
        val rows = listOf("Job" to "State", "Scan everything" to "due at 19:20", "Pair" to "playing")
        val tops = rows.map { (first, second) ->
            compose.onNode(hasText(first) and hasText(second)).assertIsDisplayed().fetchSemanticsNode().boundsInRoot.top
        }
        assertEquals(tops.sorted(), tops)
        val lefts = rows.map { (_, second) -> compose.onNodeWithText(second, useUnmergedTree = true).fetchSemanticsNode().boundsInRoot.left }
        assertEquals(1, lefts.distinct().size)
    }

    @Test fun mentionsAreOfferedWhileTyping() {
        show()
        compose.onNode(hasSetTextAction()).performClick()
        compose.onNode(hasSetTextAction()).performTextInput("@Build")
        compose.waitUntil(5000) { compose.onAllNodesWithTag("relay-mention-menu").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("relay-mention-menu").assertIsDisplayed()
    }

    private fun targetsFit(fontScale: Float) {
        show(fontScale)
        compose.runOnUiThread { relay.toggleWorking() }
        compose.waitForIdle()
        val phone = compose.onNodeWithTag("phone").fetchSemanticsNode().boundsInRoot
        val targets: List<SemanticsNode> = compose.onAllNodes(hasClickAction()).fetchSemanticsNodes()
            .filterNot { node -> node.config.any { it.key.name == "LinkTestMarker" } }
        assertTrue(targets.size > 8)
        targets.forEach { node ->
            val dp = node.layoutInfo.density.density
            val name = node.config.toString()
            assertTrue("${node.size} is a small control: $name",
                node.boundsInRoot.isEmpty || node.size.width >= 40 * dp - 1 && node.size.height >= 40 * dp - 1)
            assertTrue("${node.boundsInRoot} leaves the screen: $name", node.boundsInRoot.right <= phone.right + 1f)
        }
    }

    @Test fun everyRelayTargetIsFingerSized() = targetsFit(1f)
    @Test fun everyRelayTargetIsFingerSizedWithLargeText() = targetsFit(1.5f)
}
