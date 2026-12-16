package dev.buildmesh.remote

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MeshRoomTest {
    private fun message(
        id: String = "m1",
        at: Long = 1_000L,
        author: String = "agent",
        kind: String = "node",
        text: String = "hello",
        nodeId: Long? = null,
        recipient: String? = null,
        recipientNodeId: Long? = null,
        receipt: String? = null,
        event: String? = null,
        status: String? = null,
        choices: List<String> = emptyList(),
        requestKey: String? = null,
        pr: RoomPullRequest? = null,
        circuit: RoomCircuitRun? = null,
    ) = RoomMessage(
        id, author, kind, text, at, nodeId, recipient, recipientNodeId, receipt,
        event, status, choices, requestKey, pr, circuit,
    )

    private fun node(
        id: Long,
        name: String = "node-$id",
        status: String = "idle",
        position: Int = 0,
        provider: String = "claude",
        lifecycle: JsonObject? = null,
    ): JsonObject = buildJsonObject {
        put("id", id)
        put("name", name)
        put("status", status)
        put("position", position)
        put("provider", provider)
        if (lifecycle != null) put("lifecycle", lifecycle)
    }

    private fun lifecycle(
        kind: String,
        status: String = "awaiting_input",
        timestamp: String = "2026-11-01T09:00:00Z",
        message: String = "",
        description: String? = null,
        choices: List<String>? = null,
    ): JsonObject = buildJsonObject {
        put("kind", kind)
        put("status", status)
        put("timestamp", timestamp)
        put("message", message)
        if (description != null) {
            putJsonObject("semantic_turn") { put("description", description) }
        }
        if (choices != null) {
            putJsonObject("request") {
                put("choices", buildJsonArray { choices.forEach { add(it) } })
            }
        }
    }

    @Test fun theCommittedRoomFixtureIsReadFieldForField() {
        val messages = readRoomMessages(MobileWireFixtures.body("room_messages"))
        assertEquals(3, messages.size)
        val question = messages[0]
        assertEquals("status/17/2026-11-01T09:00:00Z/awaiting_input", question.id)
        assertEquals("Created agent", question.author)
        assertEquals("node", question.kind)
        assertEquals("Which parser?", question.text)
        assertEquals(1793793600000L, question.at)
        assertEquals(17L, question.nodeId)
        assertEquals("question", question.event)
        assertEquals("awaiting_input", question.status)
        assertEquals(listOf("Existing parser", "New parser"), question.choices)
        assertEquals("req-1", question.requestKey)
        assertNull(question.recipient)
        assertNull(question.recipientNodeId)
        assertNull(question.receipt)
        assertNull(question.pr)
        assertNull(question.circuit)

        val user = messages[1]
        assertEquals("user", user.kind)
        assertEquals("Use the existing parser.", user.text)
        assertEquals("Created agent", user.recipient)
        assertEquals(17L, user.recipientNodeId)
        assertEquals("Staged; press Enter to submit", user.receipt)
        assertNull(user.nodeId)
        assertNull(user.event)
        assertTrue(user.choices.isEmpty())

        val opened = messages[2]
        assertEquals("pr/17/42", opened.id)
        assertEquals("pr", opened.event)
        assertEquals(RoomPullRequest(42, "https://github.com/octo/repo/pull/42", "Fix deadline", "open", false), opened.pr)
        assertNull(opened.circuit)
    }

    @Test fun absentAndNullOptionalFieldsReadAsAbsent() {
        val messages = readRoomMessages(
            Json.parseToJsonElement(
                """[{"id":"m","author":"a","kind":"system","text":"t","at":7,"event":null,"recipient":null,"choices":null}]"""
            )
        )
        val message = messages.single()
        assertEquals(7L, message.at)
        assertNull(message.nodeId)
        assertNull(message.recipient)
        assertNull(message.recipientNodeId)
        assertNull(message.receipt)
        assertNull(message.event)
        assertNull(message.status)
        assertNull(message.requestKey)
        assertNull(message.pr)
        assertNull(message.circuit)
        assertTrue(message.choices.isEmpty())
    }

    @Test fun circuitMessagesAreReadFromTheirObject() {
        val messages = readRoomMessages(
            Json.parseToJsonElement(
                """[{"id":"circuit/9/completed","author":"Circuits","kind":"system","text":"run","at":3,"event":"circuit","circuit":{"runId":9,"name":"Loop","state":"completed"}}]"""
            )
        )
        assertEquals(RoomCircuitRun(9, "Loop", "completed"), messages.single().circuit)
    }

    @Test fun theCommittedSendOutcomeCarriesItsFailuresAndCompanionTask() {
        val outcome = readRoomSendOutcome(MobileWireFixtures.body("room_send_outcome"))
        assertEquals(
            listOf(RoomSendFailure("Created agent", 17, "Choose an Agent Node to receive the message.")),
            outcome.failures,
        )
        assertEquals(MobileWireFixtures.obj("companion_task"), outcome.companionTask)
    }

    @Test fun aSendOutcomeWithoutCompanionTaskHasNoTask() {
        val outcome = readRoomSendOutcome(Json.parseToJsonElement("""{"failures":[]}"""))
        assertTrue(outcome.failures.isEmpty())
        assertNull(outcome.companionTask)
        val blank = readRoomSendOutcome(Json.parseToJsonElement("""{"failures":[],"companionTask":null}"""))
        assertNull(blank.companionTask)
    }

    @Test fun roomSendBodyMatchesTheCommittedRequestAndOmitsNodeIdForCompanion() {
        val body = roomSendBody("Use the existing parser.", listOf(RoomRecipient("node", 17)))
        assertEquals(MobileWireFixtures.body("room_send_request"), body)
        val companion = roomSendBody("hello", listOf(RoomRecipient("assistant", null)))
        assertEquals(
            Json.parseToJsonElement("""{"text":"hello","recipients":[{"kind":"assistant"}]}"""),
            companion,
        )
    }

    @Test fun companionRespondBodyMatchesTheCommittedRequest() {
        assertEquals(
            MobileWireFixtures.body("companion_respond_request"),
            companionRespondBody(2, true),
        )
        assertEquals(
            Json.parseToJsonElement("""{"revision":5,"approved":false}"""),
            companionRespondBody(5, false),
        )
    }

    @Test fun meshGitHubUrlIsNullWhenAbsentOrBlank() {
        assertEquals(
            "https://github.com/alondero/buildmesh",
            readMeshGitHubUrl(MobileWireFixtures.body("mesh_github_url")),
        )
        assertNull(readMeshGitHubUrl(Json.parseToJsonElement("""{"url":null}""")))
        assertNull(readMeshGitHubUrl(Json.parseToJsonElement("""{"url":"   "}""")))
        assertNull(readMeshGitHubUrl(Json.parseToJsonElement("""{}""")))
    }

    @Test fun messageEventPrefersTheTypedEventAndFallsBackToTheId() {
        assertEquals("question", messageEvent(message(event = "question", id = "whatever")))
        assertEquals("status", messageEvent(message(id = "status/1/2026/running")))
        assertEquals("question", messageEvent(message(id = "status/1/2026/awaiting_input")))
        assertEquals("transcript", messageEvent(message(id = "transcript/1/123")))
        assertEquals("pr", messageEvent(message(id = "pr/1/42")))
        assertEquals("pr", messageEvent(message(id = "pr-merged/42")))
        assertEquals("pr", messageEvent(message(id = "pr-closed/42")))
        assertEquals("circuit", messageEvent(message(id = "circuit/9/completed")))
        assertNull(messageEvent(message(id = "plain")))
        assertEquals("status", messageEvent(message(id = "status/1/x/running", event = "")))
    }

    @Test fun newsworthyAndUnreadCountFollowTheDesktopRule() {
        val user = message(id = "u", at = 10, kind = "user")
        val status = message(id = "status/1/1/running", at = 20, event = "status", text = "Running")
        val agent = message(id = "a", at = 30, nodeId = 1)
        val late = message(id = "b", at = 41, nodeId = 1)
        assertFalse(isNewsworthy(user))
        assertFalse(isNewsworthy(status))
        assertTrue(isNewsworthy(agent))
        assertEquals(0, unreadCount(listOf(user, status, agent, late), null))
        assertEquals(1, unreadCount(listOf(user, status, agent, late), 30))
        assertEquals(2, unreadCount(listOf(user, status, agent, late), 29))
        assertEquals(0, unreadCount(listOf(user, status), 0))
    }

    @Test fun openPullRequestsReplaysOpenAndSettledReportsPerNode() {
        val openOld = RoomPullRequest(1, "https://x/1", "Old", "open", false)
        val openNew = RoomPullRequest(2, "https://x/2", "New", "open", true)
        val closedOld = RoomPullRequest(1, "https://x/1", "Old", "closed", false)
        val mergedNew = RoomPullRequest(2, "https://x/2", "New", "merged", false)
        val messages = listOf(
            message(id = "pr/7/1", nodeId = 7, event = "pr", pr = openOld),
            message(id = "pr/7/2", nodeId = 7, event = "pr", pr = openNew),
            message(id = "pr-closed/1", nodeId = 7, event = "pr", pr = closedOld),
        )
        assertEquals(mapOf(7L to openNew), openPullRequests(messages))
        val settled = messages + message(id = "pr-merged/2", nodeId = 7, event = "pr", pr = mergedNew)
        assertTrue(openPullRequests(settled).isEmpty())
        assertEquals(mapOf(8L to openOld), openPullRequests(listOf(
            message(id = "pr/8/1", nodeId = 8, event = "pr", pr = openOld),
            message(id = "pr-merged/1", nodeId = null, kind = "system", event = "pr", pr = mergedNew),
        )))
    }

    @Test fun viewsFilterTheRoomTheDesktopWay() {
        val pr = RoomPullRequest(1, "https://x/1", "One", "open", false)
        val messages = listOf(
            message(id = "q", nodeId = 17, event = "question", text = "Which?"),
            message(id = "pr/17/1", nodeId = 17, event = "pr", pr = pr),
            message(id = "user-c", kind = "user", recipient = "Companion", text = "hi"),
            message(id = "assistant", kind = "assistant", author = "Companion", text = "hello"),
            message(id = "to-node", kind = "user", recipient = "api", recipientNodeId = 17, text = "go"),
            message(id = "status/17/1/running", nodeId = 17, event = "status", text = "Running"),
        )
        val nodes = listOf(node(17))
        assertEquals(messages, viewMessages(ChatView.All, messages, nodes))
        assertEquals(listOf(messages[1]), viewMessages(ChatView.Prs, messages, nodes))
        assertEquals(listOf(messages[2], messages[3]), viewMessages(ChatView.Companion, messages, nodes))
        assertEquals(
            listOf(messages[0], messages[1], messages[4], messages[5]),
            viewMessages(ChatView.Node(17), messages, nodes),
        )
        assertTrue(viewMessages(ChatView.Node(99), messages, nodes).isEmpty())
    }

    @Test fun attentionUsesTheMatchingQuestionOrSynthesizesTheLiveRequest() {
        val live = node(
            17,
            name = "api",
            status = "awaiting_input",
            lifecycle = lifecycle(
                kind = "question_requested",
                timestamp = "2026-11-01T09:00:00Z",
                message = "Which parser?",
                choices = listOf("Old", "New"),
            ),
        )
        val matching = message(
            id = "q1",
            at = 500,
            nodeId = 17,
            event = "question",
            requestKey = "question_requested@2026-11-01T09:00:00Z",
            text = "Which parser?",
        )
        assertEquals(listOf(matching), viewMessages(ChatView.Attention, listOf(matching), listOf(live)))

        val stale = matching.copy(requestKey = "question_requested@earlier")
        val synthesized = viewMessages(ChatView.Attention, listOf(stale), listOf(live)).single()
        assertEquals("live-question/17/question_requested@2026-11-01T09:00:00Z", synthesized.id)
        assertEquals("api", synthesized.author)
        assertEquals("node", synthesized.kind)
        assertEquals("question", synthesized.event)
        assertEquals(17L, synthesized.nodeId)
        assertEquals("awaiting_input", synthesized.status)
        assertEquals("Which parser?", synthesized.text)
        assertEquals(listOf("Old", "New"), synthesized.choices)
        assertEquals("question_requested@2026-11-01T09:00:00Z", synthesized.requestKey)
        assertEquals(1793523600000L, synthesized.at)
    }

    @Test fun attentionPrefersTheNewestQuestionAndFallsBackToTheOpenedTime() {
        val live = node(
            17,
            status = "awaiting_input",
            lifecycle = lifecycle(kind = "question_requested", timestamp = "not-a-date", description = "Proceed?"),
        )
        val older = message(id = "q1", at = 100, nodeId = 17, event = "question", requestKey = "question_requested@not-a-date", text = "Old?")
        val newer = message(id = "q2", at = 200, nodeId = 17, event = "question", requestKey = "question_requested@not-a-date", text = "New?")
        assertEquals(listOf(newer), attentionMessages(listOf(older, newer), listOf(live)))
        val fallback = attentionMessages(listOf(older, newer), listOf(live), openedAt = 9_000L).first()
        assertEquals(newer, fallback)

        val mismatched = listOf(older.copy(requestKey = "other"))
        val liveOnly = attentionMessages(mismatched, listOf(live), openedAt = 9_000L).single()
        assertEquals(9_000L, liveOnly.at)
        assertEquals("Proceed?", liveOnly.text)
    }

    @Test fun attentionHandlesPermissionAndUnobservedRequests() {
        val permission = node(
            5,
            name = "shell",
            status = "awaiting_input",
            lifecycle = lifecycle(kind = "permission_requested", timestamp = "2026-11-01T10:00:00Z", message = "Run Bash?"),
        )
        val live = attentionMessages(emptyList(), listOf(permission)).single()
        assertEquals("Run Bash?", live.text)
        assertTrue(live.choices.isEmpty())

        val unobserved = node(6, name = "quiet", status = "awaiting_input")
        val unobservedLive = attentionMessages(emptyList(), listOf(unobserved), openedAt = 50).single()
        assertEquals("live-question/6/unobserved", unobservedLive.id)
        assertEquals("Needs attention", unobservedLive.text)
    }

    @Test fun attentionOnlyListsWaitingNodesAndSortsByTime() {
        val a = node(1, status = "awaiting_input", lifecycle = lifecycle(kind = "question_requested", timestamp = "2026-11-01T09:00:00Z", message = "A", status = "awaiting_input"))
        val b = node(2, status = "awaiting_input", lifecycle = lifecycle(kind = "question_requested", timestamp = "2026-11-01T09:05:00Z", message = "B"))
        val idle = node(3, status = "running")
        val messages = listOf(
            message(id = "qa", at = 9_000, nodeId = 1, event = "question", requestKey = "question_requested@2026-11-01T09:00:00Z"),
            message(id = "qb", at = 3_000, nodeId = 2, event = "question", requestKey = "question_requested@2026-11-01T09:05:00Z"),
        )
        assertEquals(listOf("qb", "qa"), attentionMessages(messages, listOf(a, b, idle)).map { it.id })
    }

    @Test fun countsMatchTheViewsAndUseTheReadMarkerForUnread() {
        val waiting = node(17, status = "awaiting_input", lifecycle = lifecycle(kind = "question_requested", timestamp = "2026-11-01T09:00:00Z", message = "Which?"))
        val messages = listOf(
            message(id = "q", at = 100, nodeId = 17, event = "question", requestKey = "question_requested@2026-11-01T09:00:00Z", text = "Which?"),
            message(id = "pr/17/1", at = 200, nodeId = 17, event = "pr", pr = RoomPullRequest(1, "u", "t", "open", false)),
            message(id = "a", at = 300, kind = "assistant", author = "Companion", text = "up"),
            message(id = "u", at = 400, kind = "user", author = "You", text = "ok"),
            message(id = "status/17/1/running", at = 500, nodeId = 17, event = "status", status = "running", text = "Running"),
        )
        val withoutMarker = chatCounts(messages, listOf(waiting))
        assertEquals(ChatCounts(all = 5, attention = 1, prs = 1, companion = 1, unread = 3), withoutMarker)
        assertEquals(2, chatCounts(messages, listOf(waiting), 100L).unread)
        assertEquals(3, chatCounts(messages, listOf(waiting), 50L).unread)
        assertEquals(0, chatCounts(messages, listOf(waiting), 600L).unread)
        assertEquals(0, chatCounts(messages, listOf(waiting), null).unread)
    }

    @Test fun rosterSortsByAttentionThenPositionThenId() {
        val nodes = listOf(
            node(5, status = "running", position = 2),
            node(2, status = "idle", position = 0),
            node(4, status = "error", position = 1),
            node(3, status = "awaiting_input", position = 3),
            node(6, status = "pending", position = 0),
            node(1, status = "running", position = 2),
            node(7, status = "lost", position = 0),
            node(8, status = "spawning", position = 0),
        )
        assertEquals(listOf(3L, 7L, 4L, 6L, 8L, 1L, 5L, 2L), sortRoster(nodes).map { it.number("id") })
    }

    @Test fun rosterLinePrefersTheRequestThenTheLatestMessageThenTheLabel() {
        val waiting = node(
            17,
            status = "awaiting_input",
            lifecycle = lifecycle(kind = "permission_requested", message = "Run the command?"),
        )
        assertEquals("Run the command?", rosterLine(waiting, message(text = "later")))

        val running = node(18, status = "running")
        val latest = message(text = "\n## Heading **bold** with `code`\nsecond")
        assertEquals("Heading bold with code", rosterLine(running, latest))
        assertEquals("Running", rosterLine(running, null))
        assertEquals("Running", rosterLine(running, message(id = "status/18/1/running", event = "status", text = "Running", status = "running")))
        assertEquals("Running", rosterLine(running, message(text = "   \n  ")))

        val question = node(
            19,
            status = "awaiting_input",
            lifecycle = lifecycle(kind = "question_requested", message = ""),
        )
        assertEquals("Needs an answer", rosterLine(question, null))

        val permission = node(
            20,
            status = "awaiting_input",
            lifecycle = lifecycle(kind = "permission_requested", message = ""),
        )
        assertEquals("Needs permission", rosterLine(permission, null))
    }

    @Test fun nodeActivityTracksEveryNodeMessageAndLatestNonRoutineMessage() {
        val open = RoomPullRequest(1, "u", "t", "open", false)
        val q = message(id = "q", at = 10, nodeId = 1, event = "question", text = "First")
        val status = message(id = "status/1/2/awaiting_input", at = 20, nodeId = 1, event = "status", text = "Status")
        val pr = message(id = "pr/1/1", at = 30, nodeId = 1, event = "pr", pr = open, text = "PR")
        val transcript = message(id = "transcript/1/40", at = 40, nodeId = 1, event = "transcript", text = "Done")
        val user = message(id = "u", at = 50, kind = "user", recipientNodeId = 1, text = "Thanks")
        val assistant = message(id = "a", at = 60, kind = "assistant", text = "Hello")
        val other = message(id = "o", at = 70, nodeId = 1, kind = "system", text = "Note")
        val note = message(id = "note", at = 80, nodeId = 1, text = "Note")
        val activity = nodeActivity(listOf(q, status, pr, transcript, user, assistant, other, note))
        assertEquals(note, activity.latest[1L])
        assertEquals(80L, activity.lastAt[1L])
        assertEquals(setOf(1L), activity.latest.keys)
        val statusOnly = nodeActivity(listOf(status, user, assistant, other))
        assertTrue(statusOnly.latest.isEmpty())
        assertEquals(20L, statusOnly.lastAt[1L])
    }
}
