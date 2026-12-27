package dev.buildmesh.remote

import androidx.activity.ComponentActivity
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.click
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeDown
import androidx.compose.ui.test.swipeUp
import androidx.lifecycle.Lifecycle
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class MeshChatScreenTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

    private class FakeBackend : ChatBackend {
        var messages: List<RoomMessage> = emptyList()
        var task: JsonObject? = null
        var githubUrl: String? = null
        var reads = 0
        var failures: List<RoomSendFailure> = emptyList()
        val sent = mutableListOf<Triple<Long, String, List<RoomRecipient>>>()
        val responded = mutableListOf<Triple<String, Long, Boolean>>()
        val cancelled = mutableListOf<String>()

        override suspend fun roomMessages(meshId: Long): List<RoomMessage> {
            reads += 1
            return messages
        }

        override suspend fun sendRoomMessage(meshId: Long, text: String, recipients: List<RoomRecipient>): RoomSendOutcome {
            sent += Triple(meshId, text, recipients)
            return RoomSendOutcome(failures, null)
        }

        override suspend fun companionTask(): JsonObject? = task

        override suspend fun cancelCompanion(id: String) {
            cancelled += id
        }

        override suspend fun respondCompanion(id: String, revision: Long, approved: Boolean) {
            responded += Triple(id, revision, approved)
        }

        override suspend fun meshGitHubUrl(meshId: Long): String? = githubUrl
    }

    private class MemoryStore : ChatDraftStore {
        var draft = ""
        var readAt = 0L
        override fun chatDraft(meshId: Long) = draft
        override fun saveChatDraft(meshId: Long, text: String) {
            draft = text
        }
        override fun chatReadAt(meshId: Long) = readAt
        override fun saveChatReadAt(meshId: Long, at: Long) {
            readAt = at
        }
    }

    private class FakeFeed : FeedSource {
        private val listeners = mutableListOf<FeedListener>()
        var emitted = 0
            private set

        override fun attach(listener: FeedListener) {
            listeners += listener
        }

        override fun detach(listener: FeedListener) {
            listeners -= listener
        }

        fun emit(event: FeedEvent) {
            emitted += 1
            listeners.toList().forEach { it.onEvent(event) }
        }
    }

    private fun node(id: Long, name: String, status: String = "running") = buildJsonObject {
        put("id", id)
        put("name", name)
        put("status", status)
        put("provider", "claude")
        put("mesh_id", 3L)
        put("path", "/repo")
    }

    private fun statusMessage(id: String, at: Long, text: String) = RoomMessage(
        id = id,
        author = "Created agent",
        kind = "node",
        text = text,
        at = at,
        nodeId = 17L,
        recipient = null,
        recipientNodeId = null,
        receipt = null,
        event = "status",
        status = "ready",
        choices = emptyList(),
        requestKey = null,
        pr = null,
        circuit = null,
    )

    private fun show(backend: FakeBackend, store: MemoryStore, nodes: List<JsonObject>, feed: FakeFeed = FakeFeed()) {
        compose.setContent {
            BuildmeshTheme {
                MeshChatScreen(backend, 3L, nodes, store, {}, {}, feed)
            }
        }
    }

    private fun loaded(backend: FakeBackend) {
        compose.waitUntil(5000) { backend.reads > 0 && compose.onAllNodesWithTag("mesh-chat").fetchSemanticsNodes().isNotEmpty() }
    }

    private fun type(text: String) {
        compose.onNode(hasSetTextAction()).performTextInput(text)
    }

    @Test fun theRoomRendersItsRowsAndTheUnreadDivider() {
        val backend = FakeBackend().apply { messages = readRoomMessages(MobileWireFixtures.body("room_messages")) }
        val store = MemoryStore().apply { readAt = 1793793630000L }
        show(backend, store, listOf(node(17, "Created agent", "awaiting_input")))
        loaded(backend)
        compose.waitUntil(5000) { compose.onAllNodesWithText("Which parser?").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("Which parser?").assertIsDisplayed()
        compose.onNodeWithText("Use the existing parser.").assertIsDisplayed()
        compose.onNodeWithText("New").assertIsDisplayed()
        compose.onNodeWithText("#42 Fix deadline").assertIsDisplayed()
        compose.onNodeWithText("Staged; press Enter to submit").assertIsDisplayed()
        compose.waitUntil(5000) { store.readAt > 1793793630000L }
    }

    @Test fun tabsAndTheRosterNarrowTheConversation() {
        val backend = FakeBackend().apply { messages = readRoomMessages(MobileWireFixtures.body("room_messages")) }
        show(backend, MemoryStore(), listOf(node(17, "Created agent", "awaiting_input"), node(18, "Other agent")))
        loaded(backend)
        compose.waitUntil(5000) { compose.onAllNodesWithText("Use the existing parser.").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("Pull requests").performClick()
        compose.waitUntil(5000) { compose.onAllNodesWithText("Use the existing parser.").fetchSemanticsNodes().isEmpty() }
        compose.onNodeWithText("#42 Fix deadline").assertIsDisplayed()
        compose.onNodeWithText("Activity").performClick()
        compose.waitUntil(5000) { compose.onAllNodesWithText("Use the existing parser.").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("Team").performClick()
        compose.onNodeWithText("Other agent").performClick()
        compose.waitUntil(5000) { compose.onAllNodesWithText("Use the existing parser.").fetchSemanticsNodes().isEmpty() }
        compose.onNodeWithText("No messages with Other agent yet.").assertIsDisplayed()
    }

    @Test fun theMentionMenuFillsTheDraftAndSendPostsTheResolvedBody() {
        val backend = FakeBackend()
        val store = MemoryStore()
        show(backend, store, listOf(node(17, "Created agent")))
        loaded(backend)
        type("@Cre")
        compose.waitUntil(5000) { compose.onAllNodesWithTag("mesh-chat-mention-menu").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("Created agent").performClick()
        type("Ship it")
        compose.onNodeWithText("Send").performClick()
        compose.waitUntil(5000) { backend.sent.isNotEmpty() }
        assertEquals("Ship it", backend.sent.single().second)
        assertEquals(listOf(RoomRecipient("node", 17L)), backend.sent.single().third)
        assertEquals("", store.draft)
    }

    @Test fun theMentionMenuReopensAtTheStartAfterAPickAndSend() {
        val backend = FakeBackend()
        val store = MemoryStore()
        show(backend, store, listOf(node(17, "Created agent")))
        loaded(backend)
        type("@Cre")
        compose.waitUntil(5000) { compose.onAllNodesWithTag("mesh-chat-mention-menu").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("Created agent").performClick()
        type("Ship it")
        compose.onNodeWithText("Send").performClick()
        compose.waitUntil(5000) { backend.sent.isNotEmpty() && store.draft.isEmpty() }
        type("@")
        compose.waitUntil(5000) { compose.onAllNodesWithTag("mesh-chat-mention-menu").fetchSemanticsNodes().isNotEmpty() }
    }

    @Test fun aPartialFailureKeepsTheBodyAndRestoresTheFailedTag() {
        val backend = FakeBackend().apply {
            failures = listOf(RoomSendFailure("Created agent", 17L, "Choose an Agent Node to receive the message."))
        }
        val store = MemoryStore()
        show(backend, store, listOf(node(17, "Created agent"), node(18, "Other agent")))
        loaded(backend)
        type("@Cre")
        compose.waitUntil(5000) { compose.onAllNodesWithTag("mesh-chat-mention-menu").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("Created agent").performClick()
        type("@Oth")
        compose.waitUntil(5000) { compose.onAllNodesWithTag("mesh-chat-mention-menu").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("Other agent").performClick()
        type("Ship it")
        compose.onNodeWithText("Send").performClick()
        compose.waitUntil(5000) { backend.sent.isNotEmpty() }
        assertEquals("@Created agent Ship it", store.draft)
        compose.onNodeWithText("Created agent: Choose an Agent Node to receive the message.").assertIsDisplayed()
    }

    @Test fun theCompanionConfirmationRespondsWithTheTaskRevision() {
        val task = MobileWireFixtures.obj("companion_task")
        val backend = FakeBackend().apply { this.task = task }
        show(backend, MemoryStore(), listOf(node(17, "Created agent")))
        loaded(backend)
        compose.waitUntil(5000) { compose.onAllNodesWithText("Confirm action").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("Confirm action").performClick()
        compose.waitUntil(5000) { backend.responded.isNotEmpty() }
        assertEquals(Triple(task.text("id"), task.number("revision"), true), backend.responded.single())
        compose.onNodeWithText("Cancel task").performClick()
        compose.waitUntil(5000) { backend.cancelled.isNotEmpty() }
        assertEquals(listOf(task.text("id")), backend.cancelled)
    }

    @Test fun aCompanionTaskForAnotherMeshBlocksCompanionSends() {
        val task = buildJsonObject {
            MobileWireFixtures.obj("companion_task").forEach { (key, value) -> put(key, value) }
            put("mesh_id", 99L)
        }
        val backend = FakeBackend().apply { this.task = task }
        show(backend, MemoryStore(), listOf(node(17, "Created agent")))
        loaded(backend)
        compose.waitUntil(5000) { compose.onAllNodesWithText("✦ Catch me up").fetchSemanticsNodes().isEmpty() }
        compose.onNodeWithText("Cancel task").assertDoesNotExist()
        type("How is the mesh doing?")
        compose.onNodeWithText("Companion is busy with another request.").assertIsDisplayed()
        compose.onNodeWithText("Send").assertIsNotEnabled()
        compose.onNodeWithText("Send").performTouchInput { click() }
        compose.waitForIdle()
        assertEquals(0, backend.sent.size)
    }

    @Test fun aStaleCompanionUpdateDoesNotBringBackAnOlderTask() {
        val task = MobileWireFixtures.obj("companion_task")
        val backend = FakeBackend().apply { this.task = task }
        val feed = FakeFeed()
        show(backend, MemoryStore(), listOf(node(17, "Created agent")), feed)
        loaded(backend)
        compose.waitUntil(5000) { compose.onAllNodesWithText("Confirm action").fetchSemanticsNodes().isNotEmpty() }
        val newer = buildJsonObject {
            task.forEach { (key, value) -> put(key, value) }
            put("revision", task.number("revision") + 1)
            put("status", "completed")
            put("confirmation", JsonNull)
        }
        feed.emit(FeedEvent.CompanionUpdated(newer))
        compose.waitUntil(5000) { compose.onAllNodesWithText("Confirm action").fetchSemanticsNodes().isEmpty() }
        val stale = buildJsonObject {
            task.forEach { (key, value) -> put(key, value) }
            put("revision", task.number("revision") - 1)
        }
        feed.emit(FeedEvent.CompanionUpdated(stale))
        compose.waitForIdle()
        compose.onNodeWithText("Confirm action").assertDoesNotExist()
    }

    @Test fun theRecapOpensWithItsRanges() {
        val backend = FakeBackend().apply { messages = readRoomMessages(MobileWireFixtures.body("room_messages")) }
        show(backend, MemoryStore(), listOf(node(17, "Created agent", "awaiting_input")))
        loaded(backend)
        compose.onNodeWithText("Recap").performClick()
        compose.waitUntil(5000) { compose.onAllNodesWithTag("mesh-chat-digest").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("Today").assertIsDisplayed()
        compose.onNodeWithText("Last hour").assertIsDisplayed()
        compose.onNodeWithText("Last 24 hours").assertIsDisplayed()
    }

    @Test fun theRecapOpensByItselfAfterAWhileAway() {
        val now = System.currentTimeMillis()
        val backend = FakeBackend().apply {
            messages = readRoomMessages(MobileWireFixtures.body("room_messages")) +
                statusMessage("status/17/now", now, "Finished the parser work")
        }
        val store = MemoryStore().apply { readAt = now - 30 * 60_000L }
        show(backend, store, listOf(node(17, "Created agent", "awaiting_input")))
        loaded(backend)
        compose.waitUntil(5000) { compose.onAllNodesWithTag("mesh-chat-digest").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("Since you left").assertIsDisplayed()
    }

    @Test fun aClosedQuestionStillShowsItsChoices() {
        val backend = FakeBackend().apply { messages = readRoomMessages(MobileWireFixtures.body("room_messages")) }
        show(backend, MemoryStore(), emptyList())
        loaded(backend)
        compose.waitUntil(5000) { compose.onAllNodesWithText("Which parser?").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("Existing parser").assertIsDisplayed()
        compose.onNodeWithText("New parser").assertIsDisplayed()
    }

    @Test fun theRoomReloadsOnlyForItsOwnMesh() {
        val backend = FakeBackend()
        val feed = FakeFeed()
        show(backend, MemoryStore(), listOf(node(17, "Created agent")), feed)
        loaded(backend)
        val reads = backend.reads
        feed.emit(FeedEvent.RoomUpdated(99L))
        compose.waitForIdle()
        assertEquals(reads, backend.reads)
        feed.emit(FeedEvent.RoomUpdated(3L))
        compose.waitUntil(5000) { backend.reads > reads }
    }

    @Test fun aPausedScreenDoesNotMarkNewMessagesRead() {
        val backend = FakeBackend().apply { messages = readRoomMessages(MobileWireFixtures.body("room_messages")) }
        val store = MemoryStore().apply { readAt = 1793793630000L }
        val feed = FakeFeed()
        show(backend, store, listOf(node(17, "Created agent", "awaiting_input")), feed)
        loaded(backend)
        compose.waitUntil(5000) { store.readAt > 1793793630000L }
        val marked = store.readAt
        compose.activityRule.scenario.moveToState(Lifecycle.State.CREATED)
        backend.messages = backend.messages + statusMessage("status/17/now", System.currentTimeMillis(), "Finished the parser work")
        feed.emit(FeedEvent.RoomUpdated(3L))
        compose.waitUntil(5000) { backend.reads > 1 }
        assertEquals(marked, store.readAt)
        compose.activityRule.scenario.moveToState(Lifecycle.State.RESUMED)
        compose.waitUntil(5000) { store.readAt > marked }
    }

    private fun reply(id: String, at: Long, text: String) =
        statusMessage(id, at, text).copy(author = "Companion", kind = "assistant", nodeId = null, event = null, status = null)

    private fun arrive(backend: FakeBackend, feed: FakeFeed, message: RoomMessage) {
        val reads = backend.reads
        backend.messages = backend.messages + message
        feed.emit(FeedEvent.RoomUpdated(3L))
        compose.waitUntil(5000) { backend.reads > reads }
        compose.waitForIdle()
    }

    private fun longReply(name: String, at: Long) =
        reply(name, at, "```\n" + (1..120).joinToString("\n") { "$name line $it" } + "\n```")

    @Test fun theChannelOpensAtItsEndAndKeepsUpWithLongMessages() {
        val start = System.currentTimeMillis() - 60_000L
        val backend = FakeBackend().apply { messages = (1..8).map { longReply("old$it", start + it) } }
        val feed = FakeFeed()
        show(backend, MemoryStore(), listOf(node(17, "Created agent")), feed)
        loaded(backend)
        compose.waitUntil(5000) { compose.onAllNodesWithText("old8 line 120", substring = true).fetchSemanticsNodes().isNotEmpty() }
        assertAtEnd()
        for (step in 1..3) {
            arrive(backend, feed, longReply("new$step", start + 100 + step))
            compose.onNodeWithText("new$step line 120", substring = true).assertIsDisplayed()
            assertAtEnd()
        }
        compose.onNodeWithText("Pull requests").performClick()
        compose.waitForIdle()
        compose.onNodeWithText("Activity").performClick()
        compose.waitForIdle()
        compose.onNodeWithText("new3 line 120", substring = true).assertIsDisplayed()
        assertAtEnd()
    }

    @Test fun aNewMessageLeavesSomeoneReadingEarlierOnesWhereTheyAre() {
        val start = System.currentTimeMillis() - 60_000L
        val backend = FakeBackend().apply { messages = (1..8).map { longReply("old$it", start + it) } }
        val store = MemoryStore()
        val feed = FakeFeed()
        show(backend, store, listOf(node(17, "Created agent")), feed)
        loaded(backend)
        compose.waitUntil(5000) { store.readAt > 0L }
        compose.onNodeWithTag("mesh-chat-log").performTouchInput { swipeDown() }
        compose.waitForIdle()
        val marked = store.readAt
        val before = scrollRange()
        arrive(backend, feed, longReply("new", start + 100))
        assertEquals(before.first, scrollRange().first)
        assertEquals(marked, store.readAt)
        repeat(12) {
            compose.onNodeWithTag("mesh-chat-log").performTouchInput { swipeUp() }
            compose.waitForIdle()
        }
        assertAtEnd()
        arrive(backend, feed, longReply("later", start + 200))
        compose.onNodeWithText("later line 120", substring = true).assertIsDisplayed()
        assertAtEnd()
    }

    @Test fun leavingAfterATabChangeKeepsUnseenMessagesUnread() {
        val start = System.currentTimeMillis() - 60_000L
        val backend = FakeBackend().apply { messages = (1..8).map { longReply("old$it", start + it) } }
        val store = MemoryStore()
        val feed = FakeFeed()
        var shown by mutableStateOf(true)
        compose.setContent {
            BuildmeshTheme {
                if (shown) MeshChatScreen(backend, 3L, listOf(node(17, "Created agent")), store, {}, {}, feed)
            }
        }
        loaded(backend)
        compose.waitUntil(5000) { store.readAt > 0L }
        compose.onNodeWithText("Pull requests").performClick()
        compose.waitForIdle()
        compose.onNodeWithText("Activity").performClick()
        compose.waitForIdle()
        compose.onNodeWithTag("mesh-chat-log").performTouchInput { swipeDown() }
        compose.waitForIdle()
        val marked = store.readAt
        arrive(backend, feed, longReply("new", start + 100))
        shown = false
        compose.waitForIdle()
        assertEquals(marked, store.readAt)
    }

    private fun scrollRange(): Pair<Float, Float> {
        val range = compose.onNodeWithTag("mesh-chat-log").fetchSemanticsNode().config[SemanticsProperties.VerticalScrollAxisRange]
        return range.value() to range.maxValue()
    }

    private fun assertAtEnd() {
        val (value, max) = scrollRange()
        assertEquals(max, value, 0f)
    }
}
