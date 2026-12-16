package dev.buildmesh.remote

import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MeshRoomMentionsTest {
    private fun nodeTarget(id: Long, name: String, status: String = "running") =
        MentionTarget(id.toString(), "node", id, name, status)

    private val companion = COMPANION_MENTION_TARGET
    private val api = nodeTarget(1, "api")
    private val apiV2 = nodeTarget(2, "api-v2")
    private val webWorker = nodeTarget(3, "web worker")
    private val targets = listOf(companion, api, apiV2, webWorker)

    private fun node(id: Long, name: String, provider: String = "claude", position: Int = 0, status: String = "idle") =
        buildJsonObject {
            put("id", id)
            put("name", name)
            put("provider", provider)
            put("position", position)
            put("status", status)
        }

    @Test fun buildMentionTargetsListsCompanionFirstThenNonTerminalNodes() {
        val members = listOf(node(1, "api", position = 0), node(2, "shell", provider = "terminal", position = 1))
        val built = buildMentionTargets(members)
        assertEquals(2, built.size)
        assertEquals(companion, built[0])
        assertEquals(MentionTarget("1", "node", 1, "api", "idle"), built[1])
        assertFalse(built.any { it.kind == "node" && it.name == "shell" })
    }

    @Test fun findMentionTriggerDetectsAtAfterStartOrWhitespace() {
        assertEquals(MentionTrigger(0, 3, "ap"), findMentionTrigger("@ap", 3))
        assertEquals(MentionTrigger(6, 9, "ap"), findMentionTrigger("hello @ap", 9))
        assertNull(findMentionTrigger("user@example.com", 16))
        assertNull(findMentionTrigger("@ap\nx", 5))
        assertEquals(MentionTrigger(4, 5, ""), findMentionTrigger("hey @", 5))
        assertEquals(MentionTrigger(0, 3, "ap"), findMentionTrigger("@ap", 99))
        assertNull(findMentionTrigger("@ap", -5))
        assertNull(findMentionTrigger("@ap hi", 0))
    }

    @Test fun filterMentionTargetsRanksPrefixAboveBoundaryAboveSubstring() {
        assertEquals(targets, filterMentionTargets(targets, ""))
        assertTrue(filterMentionTargets(targets, "API").any { it.name == "api" })
        val ranked = filterMentionTargets(listOf(nodeTarget(4, "fast-api"), api, nodeTarget(5, "xapis")), "api")
        assertEquals(listOf("api", "fast-api", "xapis"), ranked.map { it.name })
        assertEquals(listOf("web worker"), filterMentionTargets(targets, "worker").map { it.name })
        assertEquals(listOf("web worker"), filterMentionTargets(targets, "web wo").map { it.name })
        val boundaryFirst = filterMentionTargets(listOf(nodeTarget(6, "xapis"), nodeTarget(7, "rapid-api")), "api")
        assertEquals(listOf("rapid-api", "xapis"), boundaryFirst.map { it.name })
        assertTrue(filterMentionTargets(targets, "Companion ").isEmpty())
    }

    @Test fun insertMentionReplacesTheTriggerAndAppendsASpaceOnlyWhenNeeded() {
        val first = insertMention("hey @ap", MentionTrigger(4, 7, "ap"), MentionTarget("2", "node", 2, "api-v2", "running"))
        assertEquals("hey @api-v2 ", first.first)
        assertEquals(4 + 1 + "api-v2".length + 1, first.second)
        val second = insertMention("hey @ap there", MentionTrigger(4, 7, "ap"), MentionTarget("2", "node", 2, "api-v2", "running"))
        assertEquals("hey @api-v2 there", second.first)
        val third = insertMention("@ap rest", MentionTrigger(0, 3, "ap"), api)
        assertEquals("@api rest", third.first)
        assertEquals(0 + 1 + 3 + 1, third.second)
    }

    @Test fun resolveMessageTargetsDefaultsToCompanionAndStripsLeadingTags() {
        val plain = resolveMessageTargets("hello there", targets)
        assertTrue(plain.tagged.isEmpty())
        assertEquals(listOf(companion), plain.recipients)
        assertEquals("hello there", plain.body)

        val single = resolveMessageTargets("@api fix the build", targets)
        assertEquals(listOf(api), single.recipients)
        assertEquals("fix the build", single.body)

        val explicit = resolveMessageTargets("@Companion what is up", targets)
        assertEquals(listOf(companion), explicit.recipients)
        assertEquals("what is up", explicit.body)

        val fanout = resolveMessageTargets("@api @web worker sync up", targets)
        assertEquals(listOf(api, webWorker), fanout.recipients)
        assertFalse(fanout.recipients.any { it.kind == "assistant" })
        assertEquals("sync up", fanout.body)

        val both = resolveMessageTargets("@api @Companion review this", targets)
        assertEquals(listOf(api, companion), both.recipients)
        assertEquals("review this", both.body)
    }

    @Test fun resolveMessageTargetsDeduplicatesAndPrefersTheLongestName() {
        val repeated = resolveMessageTargets("@api @api hello", targets)
        assertEquals(listOf(api), repeated.tagged)
        val longest = resolveMessageTargets("@api-v2 deploy it", targets)
        assertEquals(listOf(apiV2), longest.recipients)
        assertEquals("deploy it", longest.body)
        val extended = resolveMessageTargets("@api-other deploy", targets)
        assertTrue(extended.tagged.isEmpty())
        assertEquals("@api-other deploy", extended.body)
        val meta = nodeTarget(9, "a+b (test)")
        val metachar = resolveMessageTargets("@a+b (test) go", listOf(meta))
        assertEquals(listOf(meta), metachar.recipients)
        assertEquals("go", metachar.body)
    }

    @Test fun resolveMessageTargetsHandlesSeparatorsMidSentenceAndTagOnlyDrafts() {
        assertEquals("fix it", resolveMessageTargets("@api: fix it", targets).body)
        assertEquals("fix it", resolveMessageTargets("@api, fix it", targets).body)
        val mid = resolveMessageTargets("please tell @api to hurry", targets)
        assertEquals(listOf(api), mid.recipients)
        assertEquals("please tell @api to hurry", mid.body)
        val tagOnly = resolveMessageTargets("@api", targets)
        assertEquals("", tagOnly.body)
        assertEquals(listOf(api), tagOnly.recipients)
    }

    @Test fun prependMentionAddsTheTagOnceAndKeepsLeadingTags() {
        assertEquals("@api ", prependMention("", MentionTarget("1", "node", 1, "api", "running"), targets))
        assertEquals("@api fix the build", prependMention("fix the build", MentionTarget("1", "node", 1, "api", "running"), targets))
        assertEquals(
            "@api @web worker fix it",
            prependMention("@api fix it", MentionTarget("3", "node", 3, "web worker", "running"), targets),
        )
        assertEquals(
            "@api @web worker ",
            prependMention("@api", MentionTarget("3", "node", 3, "web worker", "running"), targets),
        )
        assertEquals(
            "@api fix it",
            prependMention("@api fix it", MentionTarget("1", "node", 1, "api", "running"), targets),
        )
    }
}
