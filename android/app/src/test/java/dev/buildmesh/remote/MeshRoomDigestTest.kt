package dev.buildmesh.remote

import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.ZoneId
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MeshRoomDigestTest {
    private val hour = 3_600_000L

    private fun message(
        id: String,
        at: Long,
        author: String = "agent",
        kind: String = "node",
        text: String = "text",
        nodeId: Long? = null,
        event: String? = null,
        status: String? = null,
        pr: RoomPullRequest? = null,
        circuit: RoomCircuitRun? = null,
    ) = RoomMessage(
        id, author, kind, text, at, nodeId, null, null, null,
        event, status, emptyList(), null, pr, circuit,
    )

    private fun pr(number: Long, state: String, at: Long, nodeId: Long? = null) = message(
        id = if (state == "open") "pr/$nodeId/$number" else "pr-$state/$number",
        at = at,
        author = "node-$nodeId",
        nodeId = nodeId,
        event = "pr",
        pr = RoomPullRequest(number, "https://github.com/acme/demo/pull/$number", "PR $number", state, false),
        text = "PR $number",
    )

    private fun status(nodeId: Long, value: String, at: Long) = message(
        id = "status/$nodeId/$at/$value",
        at = at,
        author = "node-$nodeId",
        nodeId = nodeId,
        event = if (value == "awaiting_input") "question" else "status",
        status = value,
        text = value,
    )

    private fun circuit(runId: Long, state: String, at: Long) = message(
        id = "circuit/$runId/$state",
        at = at,
        author = "Circuits",
        kind = "system",
        event = "circuit",
        circuit = RoomCircuitRun(runId, "Issue loop", state),
        text = "run $runId",
    )

    @Test fun recapReportsOnlyWhatHappenedAfterSince() {
        val digest = buildDigest(
            listOf(
                pr(1, "merged", 1 * hour), pr(2, "merged", 5 * hour), pr(3, "merged", 6 * hour),
                circuit(10, "completed", 2 * hour), circuit(11, "completed", 5 * hour),
                circuit(12, "failed", 5 * hour + hour / 2), circuit(13, "cancelled", 6 * hour),
            ),
            4 * hour,
        )
        assertEquals(listOf(3L, 2L), digest.merged.map { it.pr?.number })
        assertEquals(CircuitTally(1, 1, 1), digest.circuits)
        assertFalse(digest.empty)
        assertEquals(4 * hour, digest.since)
    }

    @Test fun recapLeavesOutWhatArrivedAfterTheWindowClosed() {
        val reply = message(id = "reply", at = 7 * hour, author = "Companion", kind = "assistant", text = "All quiet.")
        assertTrue(buildDigest(listOf(reply), 4 * hour, 6 * hour).empty)
        val withPr = buildDigest(listOf(pr(1, "merged", 5 * hour), reply), 4 * hour, 6 * hour)
        assertEquals(0, withPr.updates)
        assertFalse(withPr.empty)
        assertEquals(1, buildDigest(listOf(reply), 4 * hour).updates)
    }

    @Test fun recapDoesNotListAPullRequestAsOpenOnceItSettled() {
        val digest = buildDigest(
            listOf(
                pr(1, "open", 5 * hour, 7), pr(1, "merged", 6 * hour, 7),
                pr(2, "open", 5 * hour, 8), pr(2, "closed", 6 * hour, 8),
                pr(3, "open", 5 * hour, 9), pr(4, "open", 5 * hour + hour / 2, 10),
            ),
            4 * hour,
        )
        assertEquals(listOf(4L, 3L), digest.opened.map { it.pr?.number })
        assertEquals(listOf(1L), digest.merged.map { it.pr?.number })
    }

    @Test fun recapKeepsOneLinePerNodeForQuestionsFinishesAndFailures() {
        val digest = buildDigest(
            listOf(
                status(1, "awaiting_input", 5 * hour), status(1, "awaiting_input", 6 * hour),
                status(2, "completed", 5 * hour), status(3, "ready", 5 * hour),
                status(4, "error", 5 * hour), status(4, "lost", 6 * hour),
                status(5, "running", 6 * hour),
            ),
            4 * hour,
        )
        assertEquals(listOf(6 * hour), digest.questions.map { it.at })
        assertEquals(listOf(2L, 3L), digest.finished.mapNotNull { it.nodeId }.sorted())
        assertEquals(listOf(4L to "lost"), digest.failed.map { it.nodeId to it.status })
    }

    @Test fun recapCountsAgentAndAssistantMessagesAsUpdatesNotUserMessages() {
        val digest = buildDigest(
            listOf(
                message(id = "transcript/1/a", at = 5 * hour, author = "n", nodeId = 1, event = "transcript", text = "done"),
                message(id = "companion/t/1", at = 5 * hour, author = "Companion", kind = "assistant", text = "summary"),
                message(id = "u", at = 5 * hour, author = "You", kind = "user", text = "hello"),
            ),
            4 * hour,
        )
        assertEquals(2, digest.updates)
    }

    @Test fun recapIsEmptyWhenRoutineStatusLinesAreAllThatHappened() {
        val digest = buildDigest(listOf(status(1, "running", 5 * hour), status(1, "idle", 6 * hour)), 4 * hour)
        assertTrue(digest.empty)
        assertEquals(0, digest.updates)
    }

    @Test fun recapReadsLegacyMessagesWithoutATypedEventByTheirId() {
        val legacy = message(
            id = "status/3/2026-01-01T00:00:00Z/awaiting_input",
            at = 5 * hour,
            author = "n",
            nodeId = 3,
            text = "Which one?",
        )
        assertEquals(1, buildDigest(listOf(legacy), 4 * hour).questions.size)
    }

    @Test fun recapSortsMergedAndOpenedByNewestFirst() {
        val digest = buildDigest(
            listOf(
                pr(1, "merged", 5 * hour, 1),
                pr(2, "merged", 6 * hour, 2),
                pr(3, "open", 5 * hour, 3),
                pr(4, "open", 5 * hour + 1000, 4),
            ),
            4 * hour,
        )
        assertEquals(listOf(2L, 1L), digest.merged.map { it.pr?.number })
        assertEquals(listOf(4L, 3L), digest.opened.map { it.pr?.number })
    }

    @Test fun describeSpanUsesTheLargestSensibleUnit() {
        assertEquals("1 minute", describeSpan(20_000))
        assertEquals("25 minutes", describeSpan(25 * 60_000))
        assertEquals("3 hours", describeSpan(3 * hour))
        assertEquals("1 hour", describeSpan(1 * hour))
        assertEquals("3 days", describeSpan(72 * hour))
    }

    @Test fun shortAgeAbbreviatesAnAgeForTheRoster() {
        val now = 100 * hour
        assertEquals("now", shortAge(now - 10_000, now))
        assertEquals("5m", shortAge(now - 5 * 60_000, now))
        assertEquals("3h", shortAge(now - 3 * hour, now))
        assertEquals("2d", shortAge(now - 50 * hour, now))
        assertEquals("now", shortAge(now + 5_000, now))
    }

    @Test fun startOfDayIsLocalMidnight() {
        val zone = ZoneId.systemDefault()
        val noon = LocalDateTime.of(2026, 12, 14, 12, 30).atZone(zone).toInstant().toEpochMilli()
        val expected = LocalDate.of(2026, 12, 14).atStartOfDay(zone).toInstant().toEpochMilli()
        assertEquals(expected, startOfDay(noon))
        assertEquals(0, Instant.ofEpochMilli(startOfDay(noon)).atZone(zone).hour)
    }

    @Test fun digestRangeOptionsMirrorTheDesktopRecapButtons() {
        val now = LocalDateTime.of(2026, 12, 14, 12, 30).atZone(ZoneId.systemDefault()).toInstant().toEpochMilli()
        val readAt = now - 3 * hour
        val withAway = digestRangeOptions(now, readAt)
        assertEquals(
            listOf(DigestRange.Away, DigestRange.Hour, DigestRange.Today, DigestRange.Day),
            withAway.map { it.range },
        )
        assertEquals(
            listOf("Since you left", "Last hour", "Today", "Last 24 hours"),
            withAway.map { it.label },
        )
        assertEquals(
            listOf(readAt, now - hour, startOfDay(now), now - 24 * hour),
            withAway.map { it.since },
        )
        val withoutAway = digestRangeOptions(now, null)
        assertEquals(listOf(DigestRange.Hour, DigestRange.Today, DigestRange.Day), withoutAway.map { it.range })
        assertEquals(listOf("Last hour", "Today", "Last 24 hours"), withoutAway.map { it.label })
    }
}
