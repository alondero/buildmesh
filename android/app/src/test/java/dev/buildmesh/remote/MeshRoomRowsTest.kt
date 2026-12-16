package dev.buildmesh.remote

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

class MeshRoomRowsTest {
    private val hour = 3_600_000L
    private val base = startOfDay(1_800_000_000_000L)

    private fun at(hours: Long) = base + hours * hour

    private fun message(
        id: String = "m1",
        at: Long = at(12),
        author: String = "agent",
        kind: String = "node",
        text: String = "hello",
        nodeId: Long? = 1,
        recipient: String? = null,
        recipientNodeId: Long? = null,
        event: String? = null,
        status: String? = null,
        choices: List<String> = emptyList(),
        requestKey: String? = null,
        pr: RoomPullRequest? = null,
        circuit: RoomCircuitRun? = null,
    ) = RoomMessage(
        id, author, kind, text, at, nodeId, recipient, recipientNodeId, null,
        event, status, choices, requestKey, pr, circuit,
    )

    private fun pr(number: Long = 1, state: String = "open", draft: Boolean = false) =
        RoomPullRequest(number, "https://github.com/o/r/pull/$number", "PR $number", state, draft)

    private fun lifecycle(
        kind: String,
        status: String = "awaiting_input",
        timestamp: String = "2026-11-01T09:00:00Z",
        message: String = "",
        description: String? = null,
        choices: List<String>? = null,
        turnKind: String? = null,
    ): JsonObject = buildJsonObject {
        put("kind", kind)
        put("status", status)
        put("timestamp", timestamp)
        put("message", message)
        if (description != null || turnKind != null) {
            putJsonObject("semantic_turn") {
                if (turnKind != null) put("kind", turnKind)
                if (description != null) put("description", description)
            }
        }
        if (choices != null) {
            putJsonObject("request") {
                put("choices", buildJsonArray { choices.forEach { add(it) } })
            }
        }
    }

    private fun node(id: Long, status: String = "idle", lifecycle: JsonObject? = null): JsonObject =
        buildJsonObject {
            put("id", id)
            put("name", "node-$id")
            put("status", status)
            put("position", 0)
            put("provider", "claude")
            if (lifecycle != null) put("lifecycle", lifecycle)
        }

    @Test fun rowKindsCoverEveryChatFeedRow() {
        val messages = listOf(
            message(id = "status/1/1/running", at = at(12), event = null, status = "running", text = "Running"),
            message(id = "circuit/9/completed", at = at(12) + 1_000, author = "Circuits", kind = "system", nodeId = null, event = "circuit", circuit = RoomCircuitRun(9, "Loop", "completed"), text = "run"),
            message(id = "pr/1/42", at = at(12) + 2_000, event = "pr", pr = pr(42), text = "Pull request"),
            message(id = "pr-orphan", at = at(12) + 3_000, event = "pr", pr = null, text = "orphan"),
            message(id = "q", at = at(12) + 4_000, event = "question", text = "Which?\n- A\n- B"),
            message(id = "transcript/1/5", at = at(12) + 5_000, event = "transcript", text = "done"),
        )
        val rows = roomRows(messages, unreadSince = null, unreadUntil = null, now = at(13))
        assertTrue(rows.first() is RoomRow.DayDivider)
        val activities = rows.filterIsInstance<RoomRow.Activity>()
        assertEquals(2, activities.size)
        assertEquals("running", activities[0].status)
        assertEquals("Running", activities[0].line)
        assertEquals("ready", activities[1].status)
        assertEquals("Circuits", activities[1].author)
        assertEquals("Run #9 completed · Loop", activities[1].line)
        val prs = rows.filterIsInstance<RoomRow.PullRequest>()
        assertEquals(1, prs.size)
        assertEquals(42L, prs.single().pr.number)
        assertEquals("Open", prs.single().chip)
        val questions = rows.filterIsInstance<RoomRow.Question>()
        assertEquals(1, questions.size)
        assertEquals("Which?", questions.single().question)
        assertEquals(listOf("A", "B"), questions.single().choices)
        assertEquals("asked", questions.single().label)
        assertFalse(questions.single().open)
        assertNull(questions.single().requestMode)
        val messagesRows = rows.filterIsInstance<RoomRow.Message>()
        assertEquals(listOf("pr-orphan", "transcript/1/5"), messagesRows.map { it.message.id })
    }

    @Test fun dayDividersStartTheFeedAndEachNewDay() {
        val messages = listOf(
            message(id = "a", at = at(12)),
            message(id = "b", at = at(13)),
            message(id = "c", at = at(36)),
            message(id = "d", at = at(37)),
        )
        val rows = roomRows(messages, unreadSince = null, unreadUntil = null, now = at(38))
        val dividers = rows.filterIsInstance<RoomRow.DayDivider>()
        assertEquals(listOf(at(12), at(36)), dividers.map { it.at })
        assertTrue(dividers.all { it.label.isNotBlank() })
        assertFalse(dividers.any { it.foldable })
        assertNull(dividers.first().foldedText)
        assertEquals(6, rows.size)
        assertTrue(rows[0] is RoomRow.DayDivider)
        assertTrue(rows[3] is RoomRow.DayDivider)
        assertEquals(listOf("a", "b", "c", "d"), rows.filterIsInstance<RoomRow.Message>().map { it.message.id })
    }

    @Test fun unreadDividerMarksTheFirstNewNonUserMessageWithinBounds() {
        val since = base + 10_000
        val until = base + 60_000
        val messages = listOf(
            message(id = "before", at = base + 5_000),
            message(id = "user", at = base + 15_000, kind = "user", author = "You", nodeId = null),
            message(id = "first", at = base + 20_000),
            message(id = "second", at = base + 30_000),
            message(id = "after", at = base + 70_000),
        )
        val rows = roomRows(messages, unreadSince = since, unreadUntil = until, now = base + 100_000)
        val dividers = rows.filterIsInstance<RoomRow.UnreadDivider>()
        assertEquals(listOf(base + 20_000), dividers.map { it.at })
        assertFalse(dividers.single().foldable)
        assertNull(dividers.single().foldedText)
        val firstIndex = rows.indexOfFirst { it is RoomRow.UnreadDivider }
        assertEquals("first", (rows[firstIndex + 1] as RoomRow.Message).message.id)
        assertEquals("second", (rows[firstIndex + 2] as RoomRow.Message).message.id)
        assertTrue(roomRows(messages, unreadSince = null, unreadUntil = null, now = 0L).none { it is RoomRow.UnreadDivider })
        assertTrue(roomRows(messages, unreadSince = base + 71_000, unreadUntil = null, now = 0L).none { it is RoomRow.UnreadDivider })
        val bounded = roomRows(messages, unreadSince = base + 29_000, unreadUntil = base + 30_000, now = 0L)
        assertEquals(listOf(base + 30_000), bounded.filterIsInstance<RoomRow.UnreadDivider>().map { it.at })
    }

    @Test fun groupingUsesAuthorKindNodeRecipientAndFiveMinuteWindow() {
        val t0 = base + 1_000
        val messages = listOf(
            message(id = "m1", at = t0),
            message(id = "m2", at = t0 + 1_000),
            message(id = "m3", at = t0 + 1_000 + 300_000),
            message(id = "m4", at = t0 + 1_000 + 301_000),
            message(id = "m5", at = t0 + 1_000 + 302_000, recipient = "other"),
            message(id = "m6", at = t0 + 1_000 + 303_000, recipient = null),
            message(id = "m7", at = t0 + 1_000 + 304_000, author = "other"),
            message(id = "m8", at = t0 + 1_000 + 305_000, kind = "user", author = "other", nodeId = null),
            message(id = "m9", at = t0 + 1_000 + 306_000, kind = "user", author = "other", nodeId = null),
        )
        val rows = roomRows(messages, unreadSince = null, unreadUntil = null, now = 0L)
            .filterIsInstance<RoomRow.Message>()
        assertEquals(
            listOf(
                "m1" to false,
                "m2" to true,
                "m3" to false,
                "m4" to true,
                "m5" to false,
                "m6" to false,
                "m7" to false,
                "m8" to false,
                "m9" to true,
            ),
            rows.map { it.message.id to it.grouped },
        )
    }

    @Test fun dayAndUnreadDividersResetGrouping() {
        val sameDay = listOf(
            message(id = "a", at = at(12)),
            message(id = "b", at = at(12) + 1_000),
            message(id = "c", at = at(36)),
            message(id = "d", at = at(36) + 1_000),
        )
        val dayRows = roomRows(sameDay, unreadSince = null, unreadUntil = null, now = 0L)
            .filterIsInstance<RoomRow.Message>()
        assertEquals(listOf(false, true, false, true), dayRows.map { it.grouped })

        val unread = listOf(
            message(id = "a", at = at(12)),
            message(id = "b", at = at(12) + 1_000),
            message(id = "c", at = at(12) + 2_000),
        )
        val unreadRows = roomRows(unread, unreadSince = at(12) + 500, unreadUntil = null, now = 0L)
            .filterIsInstance<RoomRow.Message>()
        assertEquals(listOf(false, false, true), unreadRows.map { it.grouped })
    }

    @Test fun messageRowsCarryTheirTextAsFoldedText() {
        val text = "A long message\nwith two lines"
        val rows = roomRows(listOf(message(id = "m", at = at(12), text = text)), unreadSince = null, unreadUntil = null, now = 0L)
            .filterIsInstance<RoomRow.Message>()
        val row = rows.single()
        assertTrue(row.foldable)
        assertEquals(text, row.foldedText)
    }

    @Test fun pullRequestChipsFollowStateAndDraft() {
        val messages = listOf(
            message(id = "p1", at = at(12), event = "pr", pr = pr(1, "merged")),
            message(id = "p2", at = at(12) + 1_000, event = "pr", pr = pr(2, "closed")),
            message(id = "p3", at = at(12) + 2_000, event = "pr", pr = pr(3, "open", draft = true)),
            message(id = "p4", at = at(12) + 3_000, event = "pr", pr = pr(4, "open", draft = false)),
        )
        val rows = roomRows(messages, unreadSince = null, unreadUntil = null, now = 0L)
            .filterIsInstance<RoomRow.PullRequest>()
        assertEquals(listOf("Merged", "Closed", "Draft", "Open"), rows.map { it.chip })
        assertTrue(rows.all { !it.foldable && it.foldedText == null })
        assertEquals("merged", rows[0].pr.state)
    }

    @Test fun activityStatusAndLinesMapTheDesktopGlyphAndText() {
        val messages = listOf(
            message(id = "c1", at = at(12), author = "Circuits", kind = "system", nodeId = null, event = "circuit", circuit = RoomCircuitRun(1, "Build", "completed"), text = "text"),
            message(id = "c2", at = at(12) + 1_000, author = "Circuits", kind = "system", nodeId = null, event = "circuit", circuit = RoomCircuitRun(2, "Build", "failed"), text = "text"),
            message(id = "c3", at = at(12) + 2_000, author = "Circuits", kind = "system", nodeId = null, event = "circuit", circuit = RoomCircuitRun(3, "Build", "cancelled"), text = "text"),
            message(id = "s1", at = at(12) + 3_000, event = "status", status = "awaiting_input", text = "first\nsecond"),
            message(id = "s2", at = at(12) + 4_000, event = "status", status = "bogus", text = "line"),
            message(id = "status/1/x/running", at = at(12) + 5_000, event = "status", status = null, text = "line"),
            message(id = "status/1/x/unknown", at = at(12) + 6_000, event = "status", status = null, text = "line"),
        )
        val rows = messages.map { message ->
            roomRows(listOf(message), unreadSince = null, unreadUntil = null, now = 0L)
                .filterIsInstance<RoomRow.Activity>()
                .single()
        }
        assertEquals(listOf("ready", "error", "idle", "awaiting_input", "idle", "running", "idle"), rows.map { it.status })
        assertEquals(listOf("Run #1 completed · Build", "Run #2 failed · Build", "Run #3 cancelled · Build"), rows.take(3).map { it.line })
        assertEquals("Circuits", rows[0].author)
        assertEquals("agent", rows[3].author)
        assertEquals("first", rows[3].line)
        assertTrue(rows.all { !it.foldable && it.foldedText == null })
    }

    @Test fun threeActivityRowsStayOpenAndFourFoldIntoASummary() {
        val three = (1..3).map { message(id = "s$it", at = at(12) + it * 1_000L, author = "a", event = "status", status = "running", text = "Run $it") }
        val threeRows = roomRows(three, unreadSince = null, unreadUntil = null, now = 0L)
        assertEquals(3, threeRows.filterIsInstance<RoomRow.Activity>().size)
        assertTrue(threeRows.none { it is RoomRow.ActivityFold })

        val four = (1..5).map { message(id = "s$it", at = at(12) + it * 1_000L, author = "a", event = "status", status = "running", text = "Run $it") }
        val folded = roomRows(four, unreadSince = null, unreadUntil = null, now = 0L)
            .filterIsInstance<RoomRow.ActivityFold>()
            .single()
        assertEquals(5, folded.rows.size)
        assertEquals("5 status updates · a", folded.foldedText)
        assertEquals(at(12) + 5_000L, folded.lastAt)
        assertTrue(folded.foldable)
    }

    @Test fun activityFoldNamesThreeAuthorsAndCountsTheRest() {
        val messages = listOf(
            message(id = "s1", at = at(12), author = "alpha", event = "status", status = "running", text = "1"),
            message(id = "s2", at = at(12) + 1_000, author = "alpha", event = "status", status = "running", text = "2"),
            message(id = "s3", at = at(12) + 2_000, author = "Circuits", kind = "system", nodeId = null, event = "circuit", circuit = RoomCircuitRun(1, "Loop", "completed"), text = "3"),
            message(id = "s4", at = at(12) + 3_000, author = "beta", event = "status", status = "running", text = "4"),
            message(id = "s5", at = at(12) + 4_000, author = "gamma", event = "status", status = "running", text = "5"),
        )
        val folded = roomRows(messages, unreadSince = null, unreadUntil = null, now = 0L)
            .filterIsInstance<RoomRow.ActivityFold>()
            .single()
        assertEquals("5 status updates · alpha, Circuits, beta and 1 more", folded.foldedText)
        assertEquals(listOf("s1", "s2", "s3", "s4", "s5"), folded.rows.map { it.id })
    }

    @Test fun activityFoldBreaksOnNonActivityDayChangeAndUnreadStart() {
        val splitByMessage = listOf(
            message(id = "a1", at = at(12), event = "status", status = "running"),
            message(id = "a2", at = at(12) + 1_000, event = "status", status = "running"),
            message(id = "m", at = at(12) + 2_000, text = "plain"),
            message(id = "a3", at = at(12) + 3_000, event = "status", status = "running"),
            message(id = "a4", at = at(12) + 4_000, event = "status", status = "running"),
        )
        val splitRows = roomRows(splitByMessage, unreadSince = null, unreadUntil = null, now = 0L)
        assertTrue(splitRows.none { it is RoomRow.ActivityFold })
        assertEquals(4, splitRows.filterIsInstance<RoomRow.Activity>().size)

        val splitByDay = listOf(
            message(id = "b1", at = at(23), event = "status", status = "running"),
            message(id = "b2", at = at(23) + 1_000, event = "status", status = "running"),
            message(id = "b3", at = at(25), event = "status", status = "running"),
            message(id = "b4", at = at(25) + 1_000, event = "status", status = "running"),
        )
        val dayRows = roomRows(splitByDay, unreadSince = null, unreadUntil = null, now = 0L)
        assertTrue(dayRows.none { it is RoomRow.ActivityFold })
        assertEquals(4, dayRows.filterIsInstance<RoomRow.Activity>().size)
        assertEquals(2, dayRows.filterIsInstance<RoomRow.DayDivider>().size)

        val splitByUnread = listOf(
            message(id = "c1", at = at(12), event = "status", status = "running"),
            message(id = "c2", at = at(12) + 1_000, event = "status", status = "running"),
            message(id = "c3", at = at(12) + 2_000, event = "status", status = "running"),
            message(id = "c4", at = at(12) + 3_000, event = "status", status = "running"),
        )
        val unreadRows = roomRows(splitByUnread, unreadSince = at(12) + 1_500, unreadUntil = null, now = 0L)
        assertTrue(unreadRows.none { it is RoomRow.ActivityFold })
        assertEquals(4, unreadRows.filterIsInstance<RoomRow.Activity>().size)
        assertEquals(at(12) + 2_000, unreadRows.filterIsInstance<RoomRow.UnreadDivider>().single().at)
    }

    @Test fun questionRowsDeriveChoicesAndQuestionTextLikeChatFeed() {
        val derived = message(
            id = "q1",
            at = at(12),
            event = "question",
            text = "Which parser?\n- A\n- B\nPick one.\n- A\n- B",
        )
        val derivedRow = roomRows(listOf(derived), unreadSince = null, unreadUntil = null, now = 0L)
            .filterIsInstance<RoomRow.Question>()
            .single()
        assertEquals("Which parser?\nPick one.", derivedRow.question)
        assertEquals(listOf("A", "B"), derivedRow.choices)
        assertTrue(derivedRow.foldable)
        assertEquals(derivedRow.question, derivedRow.foldedText)

        val listed = message(
            id = "q2",
            at = at(12) + 1_000,
            event = "question",
            text = "Pick\n- A\n- B\nrest",
            choices = listOf("A", "A", "B"),
        )
        val listedRow = roomRows(listOf(listed), unreadSince = null, unreadUntil = null, now = 0L)
            .filterIsInstance<RoomRow.Question>()
            .single()
        assertEquals("Pick\nrest", listedRow.question)
        assertEquals(listOf("A", "B"), listedRow.choices)
    }

    @Test fun questionRowsUseLiveNodeStateWhenNodesAreSupplied() {
        val timestamp = "2026-11-01T09:00:00Z"
        val questionKey = "question_requested@$timestamp"
        val questionNode = node(
            17,
            status = "awaiting_input",
            lifecycle = lifecycle(kind = "question_requested", timestamp = timestamp, description = "Which parser?", choices = listOf("A", "B")),
        )
        val openMessage = message(
            id = "q-open",
            at = at(12),
            nodeId = 17,
            event = "question",
            requestKey = questionKey,
            text = "Which parser?\n- A\n- B",
        )
        val openRow = roomRows(listOf(openMessage), listOf(questionNode), null, null, 0L)
            .filterIsInstance<RoomRow.Question>()
            .single()
        assertTrue(openRow.open)
        assertEquals("needs an answer", openRow.label)
        assertEquals("question", openRow.requestMode)

        val staleRow = roomRows(
            listOf(openMessage.copy(requestKey = "question_requested@earlier")),
            listOf(questionNode), null, null, 0L,
        ).filterIsInstance<RoomRow.Question>().single()
        assertFalse(staleRow.open)
        assertEquals("asked", staleRow.label)
        assertNull(staleRow.requestMode)

        val permissionNode = node(
            17,
            status = "awaiting_input",
            lifecycle = lifecycle(kind = "permission_requested", timestamp = timestamp, message = "Run it?"),
        )
        val permissionMessage = openMessage.copy(requestKey = "permission_requested@$timestamp", text = "Run it?")
        val permissionRow = roomRows(listOf(permissionMessage), listOf(permissionNode), null, null, 0L)
            .filterIsInstance<RoomRow.Question>()
            .single()
        assertTrue(permissionRow.open)
        assertEquals("needs permission", permissionRow.label)
        assertEquals("permission", permissionRow.requestMode)

        val confirmationNode = node(
            17,
            status = "awaiting_input",
            lifecycle = lifecycle(
                kind = "permission_requested",
                timestamp = timestamp,
                message = "Run command?",
                turnKind = "command_confirmation",
            ),
        )
        val confirmationMessage = openMessage.copy(requestKey = "permission_requested@$timestamp", text = "Run command?")
        val confirmationRow = roomRows(listOf(confirmationMessage), listOf(confirmationNode), null, null, 0L)
            .filterIsInstance<RoomRow.Question>()
            .single()
        assertTrue(confirmationRow.open)
        assertEquals("needs permission", confirmationRow.label)
        assertEquals("confirmation", confirmationRow.requestMode)

        val unknownNode = node(
            17,
            status = "awaiting_input",
            lifecycle = lifecycle(kind = "input_required", timestamp = timestamp, message = "Hm?"),
        )
        val unknownMessage = openMessage.copy(requestKey = "input_required@$timestamp", text = "Hm?")
        val unknownRow = roomRows(listOf(unknownMessage), listOf(unknownNode), null, null, 0L)
            .filterIsInstance<RoomRow.Question>()
            .single()
        assertTrue(unknownRow.open)
        assertEquals("needs you", unknownRow.label)
        assertEquals("unknown", unknownRow.requestMode)
    }
}
