package dev.buildmesh.remote

import android.app.Application
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.width
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.test.core.app.ApplicationProvider
import kotlinx.serialization.json.Json
import androidx.compose.ui.unit.toSize
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

class LargeTextLayoutTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

    private var widthDp = 360

    @Composable
    private fun Phone(width: Int, fontScale: Float, content: @Composable () -> Unit) {
        val pixels = compose.activity.resources.displayMetrics.widthPixels
        widthDp = width
        CompositionLocalProvider(LocalDensity provides Density(pixels / width.toFloat(), fontScale)) {
            BuildmeshTheme { Surface(color = MeshColors.background) { Box(Modifier.width(width.dp)) { content() } } }
        }
    }

    private fun px(dp: Float) = compose.activity.resources.displayMetrics.widthPixels / widthDp.toFloat() * dp

    private fun boundsOf(text: String): Rect =
        compose.onNodeWithText(text, useUnmergedTree = true).fetchSemanticsNode().boundsInRoot

    private fun summaryStripFits(width: Int, fontScale: Float) {
        compose.setContent { Phone(width, fontScale) { SummaryStrip(128, 256, 384, HomeFilter.All, {}) } }
        val segments = compose.onAllNodes(isSelectable()).fetchSemanticsNodes().map { it.boundsInRoot }
        assertEquals(3, segments.size)
        HomeFilter.entries.forEachIndexed { index, filter ->
            val segment = segments[index]
            for (part in listOf("count", "label")) {
                val node = compose.onNodeWithTag("summary-$part-${filter.name}", useUnmergedTree = true).fetchSemanticsNode()
                val bounds = node.boundsInRoot
                assertTrue("$filter $part $bounds leaves $segment",
                    bounds.left >= segment.left && bounds.right <= segment.right && bounds.top >= segment.top && bounds.bottom <= segment.bottom)
                val layouts = mutableListOf<androidx.compose.ui.text.TextLayoutResult>()
                node.config[SemanticsActions.GetTextLayoutResult].action!!(layouts)
                val layout = layouts.single()
                assertTrue("$filter $part is cut short",
                    !layout.isLineEllipsized(0) && layout.getLineRight(0) - layout.getLineLeft(0) <= node.size.width + 1f)
            }
        }
    }

    @Test fun summaryStripFitsAt360() = summaryStripFits(360, 1f)
    @Test fun summaryStripFitsAt360WithLargeText() = summaryStripFits(360, 1.5f)
    @Test fun summaryStripFitsAt390() = summaryStripFits(390, 1f)
    @Test fun summaryStripFitsAt390WithLargeText() = summaryStripFits(390, 1.5f)

    private fun showWaitingNode(width: Int) {
        val app = ApplicationProvider.getApplicationContext<Application>()
        SessionStore(app).clear()
        lateinit var vm: BuildmeshViewModel
        compose.runOnUiThread { vm = BuildmeshViewModel(app) }
        val node = Json.parseToJsonElement("""{"id":9,"mesh_id":1,"name":"Waiting agent","provider":"claude","branch":"main","status":"awaiting_input",
            "lifecycle":{"kind":"permission_requested","status":"awaiting_input","message":"Allow Bash: ls -la","timestamp":"2026-10-27T10:00:00Z"}}""").obj()
        compose.setContent { Phone(width, 1.5f) { NodeScreen(node, vm, {}, {}, {}) } }
    }

    @Test fun theRequestHeadingLinesUpWithItsTextAndTheControls() {
        showWaitingNode(360)
        val heading = boundsOf("Agent request").left
        assertEquals(boundsOf("Allow Bash: ls -la").left, heading, 1f)
        assertEquals(boundsOf("Agent controls").left, heading, 1f)
    }

    @Test fun wrappedNodeControlsKeepAGap() {
        showWaitingNode(220)
        val controls = compose.onAllNodes(hasClickAction() and (hasText("Rename") or hasText("Close")))
            .fetchSemanticsNodes().map { Rect(it.positionInRoot, it.size.toSize()) }.sortedBy { it.top }
        assertTrue("The controls must wrap in a narrow pane at 150% text", controls.map { it.top }.distinct().size > 1)
        controls.zipWithNext().filter { (above, below) -> below.top > above.top }.forEach { (above, below) ->
            assertTrue("$above touches $below", below.top - above.bottom >= px(8f) - 1f)
        }
    }

    private fun staleLineKeepsItsTime(fontScale: Float) {
        val readAt = System.currentTimeMillis() - 205 * 60_000L
        compose.setContent { Phone(360, fontScale) { Box(Modifier.width(196.dp)) { StaleWorkspaceLine(readAt) } } }
        compose.waitForIdle()
        val layouts = mutableListOf<androidx.compose.ui.text.TextLayoutResult>()
        val node = compose.onNodeWithTag("stale-workspace").assertTextContains("Unreachable · 3h ago").fetchSemanticsNode()
        node.config[SemanticsActions.GetTextLayoutResult].action!!(layouts)
        assertTrue(!layouts.single().isLineEllipsized(0))
    }

    @Test fun theStaleLineKeepsItsTimeAt360() = staleLineKeepsItsTime(1f)
    @Test fun theStaleLineKeepsItsTimeAt360WithLargeText() = staleLineKeepsItsTime(1.5f)

    @Test fun aNewRequestStartsAtItsFirstLine() {
        val requests = listOf("first", "second").map { NodeInputRequest(it, "confirmation", "$it: " + "Run this command? ".repeat(40), emptyList()) }
        var shown by androidx.compose.runtime.mutableStateOf(requests[0])
        compose.setContent { Phone(360, 1f) { Box(Modifier.height(600.dp)) {
            SemanticTurnBand(shown, rememberInputReply(shown, 9, false) { _, _, _ -> true }, maxHeight = 200.dp)
        } } }
        val body = compose.onNodeWithTag("semantic-turn-request")
        body.performTouchInput { repeat(20) { swipeUp() } }
        fun position() = body.fetchSemanticsNode().config[SemanticsProperties.VerticalScrollAxisRange].value()
        compose.runOnIdle { assertTrue(position() > 0f) }
        compose.runOnIdle { shown = requests[1] }
        compose.waitForIdle()
        assertEquals(0f, position(), 0f)
    }

    @Test fun aLongTerminalRequestCanBeReadAndAnsweredWithLargeText() {
        val ending = "and then report the failing case."
        val request = NodeInputRequest("k", "confirmation", "Run this command? ".repeat(30) + ending, emptyList())
        val sent = mutableListOf<String>()
        compose.setContent { Phone(360, 1.5f) {
            Box(Modifier.height(600.dp)) {
                SemanticTurnBand(request, rememberInputReply(request, 9, false) { _, sequence, onDone -> sent += sequence; onDone(true); true }, maxHeight = 300.dp)
            }
        } }
        val band = compose.onNodeWithTag("semantic-turn-band").fetchSemanticsNode().boundsInRoot
        assertTrue(band.height <= px(300f) + 1f)
        for (label in listOf("Approve (Y)", "Deny (N)")) {
            val button = compose.onNodeWithText(label).assertIsDisplayed().fetchSemanticsNode().boundsInRoot
            assertTrue("$label $button leaves $band", button.bottom <= band.bottom && button.right <= band.right)
        }
        compose.onNodeWithText("Scroll to read the rest ↓").assertIsDisplayed()
        compose.onNodeWithTag("semantic-turn-request").performTouchInput { repeat(20) { swipeUp() } }
        compose.onNodeWithText("Scroll to read the rest ↓").assertDoesNotExist()
        compose.onNodeWithText("Deny (N)").performClick()
        compose.runOnIdle { assertEquals(listOf("n\r"), sent) }
    }

    @Test fun aHomeCardShowsTheWholeCommandItOffersToApprove() {
        val command = "Run this command? " + "cargo test --workspace && ".repeat(8) + "git push --force-with-lease"
        val node = Json.parseToJsonElement("""{"id":9,"mesh_id":1,"name":"Waiting agent","provider":"claude","branch":"main","status":"awaiting_input",
            "lifecycle":{"kind":"permission_requested","status":"awaiting_input","message":"$command","timestamp":"2026-10-27T10:00:00Z"}}""").obj()
        compose.setContent { Phone(360, 1.5f) { AttentionDeck(listOf(node), emptyList(), emptyList(), false, {}, { _, _ -> }, { _, _, _ -> true }) } }
        val layouts = mutableListOf<androidx.compose.ui.text.TextLayoutResult>()
        compose.onNodeWithText(command, useUnmergedTree = true).fetchSemanticsNode().config[SemanticsActions.GetTextLayoutResult].action!!(layouts)
        val layout = layouts.single()
        assertTrue(layout.lineCount > 3 && !layout.hasVisualOverflow)
        assertEquals(command.length, layout.getLineEnd(layout.lineCount - 1))
        compose.onNodeWithTag("provider-mark", useUnmergedTree = true).assertExists()
    }

    @Test fun suggestedAnswersWrapInsteadOfTruncating() {
        val answer = "Move to a comment-preserving parser and rewrite the save path to match"
        compose.setContent { Phone(360, 1.5f) { ReplyChip(answer, MeshColors.text, MeshColors.borderStrong, true) {} } }
        val layouts = mutableListOf<androidx.compose.ui.text.TextLayoutResult>()
        compose.onNodeWithText(answer, useUnmergedTree = true).fetchSemanticsNode().config[SemanticsActions.GetTextLayoutResult].action!!(layouts)
        val layout = layouts.single()
        assertTrue(layout.lineCount > 1)
        assertEquals(answer.length, layout.getLineEnd(layout.lineCount - 1))
    }

    private fun chatTargets(fontScale: Float) {
        val backend = object : ChatBackend {
            override suspend fun roomMessages(meshId: Long) = readRoomMessages(MobileWireFixtures.body("room_messages"))
            override suspend fun sendRoomMessage(meshId: Long, text: String, recipients: List<RoomRecipient>) = RoomSendOutcome(emptyList(), null)
            override suspend fun companionTask() = null
            override suspend fun cancelCompanion(id: String) = Unit
            override suspend fun respondCompanion(id: String, revision: Long, approved: Boolean) = Unit
            override suspend fun meshGitHubUrl(meshId: Long) = null
        }
        val store = object : ChatDraftStore {
            override fun chatDraft(meshId: Long) = ""
            override fun saveChatDraft(meshId: Long, text: String) = Unit
            override fun chatReadAt(meshId: Long) = 0L
            override fun saveChatReadAt(meshId: Long, at: Long) = Unit
        }
        val feed = object : FeedSource {
            override fun attach(listener: FeedListener) = Unit
            override fun detach(listener: FeedListener) = Unit
        }
        val nodes = Json.parseToJsonElement("""[{"id":17,"mesh_id":3,"name":"Created agent","status":"awaiting_input","provider":"claude"},
            {"id":18,"mesh_id":3,"name":"Other agent","status":"running","provider":"codex"}]""").objects()
        compose.setContent { Phone(360, fontScale) { Box(Modifier.fillMaxHeight()) { MeshChatScreen(backend, 3, nodes, store, {}, {}, feed) } } }
        compose.waitUntil(10000) { compose.onAllNodesWithText("Use the existing parser.").fetchSemanticsNodes().isNotEmpty() }
        fun whole(node: androidx.compose.ui.semantics.SemanticsNode) = node.boundsInRoot.height >= node.size.height - 1f && node.boundsInRoot.width >= node.size.width - 1f
        fun window(node: androidx.compose.ui.semantics.SemanticsNode) = generateSequence(node) { it.parent }.last().id
        fun check(where: String) {
            val root = compose.onNodeWithTag("mesh-chat").fetchSemanticsNode().boundsInRoot
            val targets = compose.onAllNodes(hasClickAction() and !hasSetTextAction()).fetchSemanticsNodes()
            assertTrue("$where has no targets", targets.isNotEmpty())
            targets.forEach { node ->
                val name = node.config.toString()
                val drawn = node.boundsInRoot
                val touch = node.touchBoundsInRoot
                val dp = node.layoutInfo.density.density
                assertTrue("$where: ${node.size} is a small control: $name", node.size.width >= 40 * dp - 1 && node.size.height >= 40 * dp - 1)
                if (drawn.width > 0f) assertTrue("$where: $touch is under 48dp: $name", touch.width >= 48 * dp - 1 && touch.height >= 48 * dp - 1)
                if (whole(node)) targets.filter { it.id != node.id && window(it) == window(node) && whole(it) && it.touchBoundsInRoot.deflate(1f).overlaps(touch.deflate(1f)) }.forEach { other ->
                    val inner = other.boundsInRoot
                    val nested = drawn.contains(inner.center) || inner.contains(drawn.center)
                    assertTrue("$where: $touch overlaps ${other.touchBoundsInRoot}: $name / ${other.config}", nested)
                }
                assertTrue("$where: ${node.boundsInRoot} leaves the screen: $name", node.boundsInRoot.right <= root.right + 1f)
            }
        }
        check("activity")
        listOf("Activity", "Needs you", "Pull requests", "Team", "Recap").forEach { compose.onNodeWithText(it).assertIsDisplayed() }
        compose.onNodeWithText("Team").performClick()
        compose.onNodeWithText("Other agent").assertIsDisplayed()
        check("team")
        compose.onNodeWithText("Other agent").performClick()
        compose.waitUntil(5000) { compose.onAllNodesWithContentDescription("Back to all activity").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithContentDescription("Back to all activity").assertIsDisplayed()
        compose.onAllNodesWithText("Other agent")[0].assertIsDisplayed()
        check("member")
        compose.onNodeWithText("Recap").performClick()
        compose.waitUntil(5000) { compose.onAllNodesWithTag("mesh-chat-digest").fetchSemanticsNodes().isNotEmpty() }
        check("recap")
    }

    @Test fun everyChatTargetIsFingerSized() = chatTargets(1f)
    @Test fun everyChatTargetIsFingerSizedWithLargeText() = chatTargets(1.5f)
}
