package dev.buildmesh.remote

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.*
import org.junit.Test

class UplinkTest {
    private val fixture = nodeUplink(MobileWireFixtures.obj("node_uplink"))

    private fun prompt(key: String, text: String = key) = UplinkEntry.Prompt(key, text)
    private fun reply(key: String, text: String = key) = UplinkEntry.Reply(key, text)
    private fun step(kind: UplinkStepKind, target: String? = null, tool: String = "Tool") = UplinkStep(tool, kind, target)
    private fun read(entries: List<UplinkEntry>, since: String? = null, revision: String = "r2", hasEarlier: Boolean = false, unchanged: Boolean = false, sync: String = "following") =
        NodeUplink(UplinkMeta("running", 0, revision = revision, hasEarlier = hasEarlier, sync = sync), entries, since, unchanged)
    private fun held(vararg entries: UplinkEntry, hasEarlier: Boolean = false) =
        HeldUplink(UplinkMeta("running", 0, revision = "r1", hasEarlier = hasEarlier), entries.toList(), 60)

    @Test fun readsTheDesktopBody() {
        assertEquals("running", fixture.meta.status)
        assertEquals("4f2a", fixture.meta.revision)
        assertTrue(fixture.meta.hasEarlier)
        assertNull(fixture.meta.readOnly)
        assertNull(fixture.since)
        assertEquals(listOf("a1", "a2", "a3"), fixture.entries.map { it.key })
        assertEquals(UplinkEntry.Prompt("a1", "Fix the login redirect"), fixture.entries[0])
        val work = fixture.entries[1] as UplinkEntry.Work
        assertEquals("Edited 1 file, ran 1 command", workSummary(work.steps))
        assertEquals("-go(path)\n+go(path + query)", work.steps[0].diff)
        assertEquals("timeout: 60", work.steps[1].detail)
        assertEquals("Working · 12m", workingLine(fixture.meta, 0))
        assertEquals("Working · 13m", workingLine(fixture.meta, 60_000))
        assertEquals("Working", workingLine(fixture.meta.copy(statusSinceMs = null), 60_000))
    }

    @Test fun anUnavailableUplinkSaysWhyInTheGlancesWords() {
        val none = nodeUplink(MobileWireFixtures.obj("node_uplink_none"))
        assertTrue(none.entries.isEmpty())
        assertEquals("This harness doesn't keep a transcript Buildmesh can read.", glanceUnavailableCopy(none.meta.unavailable!!))
    }

    @Test fun aNewerDesktopsEntriesAndStepKindsDoNotBreakTheReading() {
        val body = Json.parseToJsonElement("""{"status":"ready","entries":[{"type":"chart","key":"k1"},
            {"type":"work","key":"k2","steps":[{"tool":"Dance","kind":"dance","target":null,"diff":null,"detail":null}]}]}""")
        val entries = nodeUplink(body).entries
        assertEquals(listOf("k2"), entries.map { it.key })
        assertEquals("Used Dance", stepLine((entries.single() as UplinkEntry.Work).steps.single()))
        assertThrows(IllegalStateException::class.java) { nodeUplink(Json.parseToJsonElement("""{"status":"ready"}""")) }
    }

    @Test fun onlyAHarnessWithAStructuredChatOpensAsAnUplink() {
        val node = Json.parseToJsonElement("""{"id":1,"provider":"codex"}""").jsonObject
        fun provider(structured: String?) = JsonObject(mapOf(
            "id" to JsonPrimitive("codex"),
            "capabilities" to JsonObject(structured?.let { mapOf("structured_chat" to JsonPrimitive(it)) }.orEmpty()),
        ))
        assertTrue(hasUplink(node, listOf(provider("projected"))))
        assertTrue(hasUplink(node, listOf(provider("native"))))
        assertFalse(hasUplink(node, listOf(provider("none"))))
        assertFalse(hasUplink(node, listOf(provider("telepathic"))))
        assertFalse(hasUplink(node, listOf(provider(null))))
        assertFalse(hasUplink(node, emptyList()))
        val menu = (MobileWireFixtures.body("providers") as JsonArray).map { it.jsonObject }
        assertTrue(hasUplink(node, menu))
    }

    @Test fun asksOnlyForWhatItLacks() {
        assertEquals(UplinkRequest(null, null, 60), uplinkRequest(null, 60))
        val four = held(prompt("a"), prompt("b"), prompt("c"), prompt("d"))
        assertEquals(UplinkRequest("r1", "b", 60), uplinkRequest(four, 60))
        assertEquals(UplinkRequest("r1", null, 60), uplinkRequest(held(prompt("a"), prompt("b"), prompt("c")), 60))
        assertEquals(UplinkRequest(null, null, 60), uplinkRequest(four, 60, whole = true))
        assertEquals(UplinkRequest(null, null, 120), uplinkRequest(four, 120))
        assertEquals(UplinkRequest(null, null, 60), uplinkRequest(four.copy(meta = four.meta.copy(revision = "")), 60))
    }

    @Test fun anUnchangedReadKeepsTheEntriesAndTakesTheNewStatus() {
        val before = held(prompt("a"), hasEarlier = true)
        val next = read(emptyList(), unchanged = true)
        val merged = mergeUplink(before, next.copy(meta = next.meta.copy(status = "ready")), 60)
        assertSame(before.entries, merged.entries)
        assertEquals("ready", merged.meta.status)
        assertTrue(merged.meta.hasEarlier)
    }

    @Test fun aTailReplacesEverythingFromItsKeyAndKeepsUnchangedObjects() {
        val before = held(prompt("a"), reply("b"), reply("c", "half"), hasEarlier = true)
        val merged = mergeUplink(before, read(listOf(reply("b"), reply("c", "whole"), prompt("d")), since = "b"), 60)
        assertEquals(listOf(prompt("a"), reply("b"), reply("c", "whole"), prompt("d")), merged.entries)
        assertSame(before.entries[1], merged.entries[1])
        assertTrue("A tail read says nothing about what is before it", merged.meta.hasEarlier)
        assertEquals("r2", merged.meta.revision)
    }

    @Test fun aWholeReadReplacesAndAMissingTailKeyForcesAWholeReadNext() {
        val before = held(prompt("a"), reply("b"))
        assertEquals(listOf("z"), mergeUplink(before, read(listOf(prompt("z"))), 60).entries.map { it.key })
        val lost = mergeUplink(before, read(listOf(prompt("z")), since = "gone"), 60)
        assertEquals("", lost.meta.revision)
        assertNull(uplinkRequest(lost, 60).revision)
    }

    @Test fun anUnreadableTranscriptKeepsWhatWasRead() {
        val merged = mergeUplink(held(prompt("a"), hasEarlier = true), read(emptyList(), sync = "unreadable").let { it.copy(meta = it.meta.copy(unavailable = "shape_changed")) }, 60)
        assertEquals(listOf("a"), merged.entries.map { it.key })
        assertEquals("", merged.meta.revision)
        assertTrue(merged.meta.hasEarlier)
        assertTrue(mergeUplink(null, read(emptyList(), sync = "unreadable"), 60).entries.isEmpty())
    }

    @Test fun aVeryLongFeedDropsItsOldestEntriesAndSaysSo() {
        val before = HeldUplink(UplinkMeta("running", 0, revision = "r1"), List(UPLINK_MAX_ENTRIES) { prompt("k$it") }, 60)
        val merged = mergeUplink(before, read(listOf(prompt("k${UPLINK_MAX_ENTRIES - 1}"), prompt("new")), since = "k${UPLINK_MAX_ENTRIES - 1}"), 60)
        assertEquals(UPLINK_MAX_ENTRIES, merged.entries.size)
        assertEquals("k1", merged.entries.first().key)
        assertTrue(merged.meta.hasEarlier)
    }

    private fun sent(key: String, after: String?, state: PromptState = PromptState.Sent, at: Long = 0) = PendingPrompt(key, key, state, after, at)

    @Test fun aSentPromptStaysUntilTheTranscriptHasIt() {
        val entries = listOf(prompt("a"), reply("b"))
        assertEquals("a", lastPromptKey(entries))
        assertNull(lastPromptKey(listOf(reply("b"))))
        val pending = listOf(sent("one", "a"), sent("two", "a"))
        fun left(entries: List<UplinkEntry>, working: Boolean = true, now: Long = 0) = unsettledPrompts(pending, entries, working, now).map { it.key }
        assertEquals(listOf("one", "two"), left(entries))
        assertEquals(listOf("two"), left(entries + prompt("c")))
        assertEquals(emptyList<String>(), left(entries + prompt("c") + prompt("d")))
    }

    @Test fun aQueuedPromptIsNotSettledByTheOneBeforeIt() {
        val pending = listOf(sent("one", "a"), sent("two", "a"), sent("three", "c"))
        val entries = listOf(prompt("a"), prompt("c"))
        fun left(entries: List<UplinkEntry>) = unsettledPrompts(pending, entries, working = true, now = 0).map { it.key }
        assertEquals(listOf("two", "three"), left(entries))
        assertEquals(listOf("three"), left(entries + prompt("d")))
        val unconfirmed = listOf(sent("one", null, PromptState.Unconfirmed))
        assertEquals(1, unsettledPrompts(unconfirmed, emptyList(), working = false, now = 90_000).size)
    }

    @Test fun aRepeatedKeyReplacesOnlyFromItsLatestCopy() {
        val before = held(reply("k"), reply("x1"), reply("x2"), reply("k"), reply("y"), reply("z"))
        val merged = mergeUplink(before, read(listOf(reply("k"), reply("y"), reply("z"), reply("w")), since = "k"), 60)
        assertEquals(listOf("k", "x1", "x2", "k", "y", "z", "w"), merged.entries.map { it.key })
    }

    @Test fun aPromptTheTranscriptNeverRecordsGoesOnceTheAgentRests() {
        val pending = listOf(sent("one", null))
        assertEquals(1, unsettledPrompts(pending, emptyList(), working = true, now = 90_000).size)
        assertEquals(1, unsettledPrompts(pending, emptyList(), working = false, now = 29_999).size)
        assertEquals(0, unsettledPrompts(pending, emptyList(), working = false, now = 30_000).size)
        val sending = listOf(sent("one", null, PromptState.Sending))
        assertEquals(1, unsettledPrompts(sending, listOf(prompt("a")), working = false, now = 90_000).size)
    }

    @Test fun workReadsAsOneLine() {
        assertEquals("Edited 2 files, ran 1 command, read 1 file, searched 2 times, fetched 1 page, started 1 agent, updated the plan, used 1 other tool", workSummary(listOf(
            step(UplinkStepKind.Edit, "a"), step(UplinkStepKind.Edit, "a"), step(UplinkStepKind.Edit, "b"),
            step(UplinkStepKind.Command, "ls"), step(UplinkStepKind.Read, "a"), step(UplinkStepKind.Read, "a"),
            step(UplinkStepKind.Search, "x"), step(UplinkStepKind.Search, "x"), step(UplinkStepKind.Web, "u"),
            step(UplinkStepKind.Agent), step(UplinkStepKind.Plan), step(UplinkStepKind.Plan), step(UplinkStepKind.Other),
        )))
        assertEquals("", workSummary(emptyList()))
    }

    @Test fun aStepNamesWhatItDoesAndToWhat() {
        assertEquals("Ran npm test", stepLine(step(UplinkStepKind.Command, "npm test")))
        assertEquals("Running npm test", stepLine(step(UplinkStepKind.Command, "npm test"), doing = true))
        assertEquals("Planned", stepLine(step(UplinkStepKind.Plan)))
        assertEquals("Used Lint", stepLine(step(UplinkStepKind.Other, tool = "Lint")))
        assertEquals("Using Lint · src", stepLine(step(UplinkStepKind.Other, "src", tool = "Lint"), doing = true))
    }

    @Test fun theOutOfSyncNoticeSaysWhichWay() {
        assertNull(syncNotice("following"))
        assertEquals("Uplink is out of sync with the terminal. The agent is still working there.", syncNotice("behind"))
        assertEquals("Uplink is out of sync with the terminal. It could not read this session.", syncNotice("unreadable"))
    }

    @Test fun anAtSignAtTheCaretNamesAFile() {
        assertEquals(FileMention(4, "src/a"), fileMentionAt("see @src/a", 10))
        assertEquals(FileMention(0, ""), fileMentionAt("@", 1))
        assertEquals(FileMention(4, "s"), fileMentionAt("see @src/a", 6))
        assertNull(fileMentionAt("me@example", 10))
        assertNull(fileMentionAt("see @src ", 9))
        assertNull("The caret is on the next line", fileMentionAt("see @src\n", 9))
        assertEquals("see @src/a.ts " to 14, insertAt("see @sr", 4, 7, "@src/a.ts"))
        assertEquals("see @src/a.ts now" to 14, insertAt("see @sr now", 4, 7, "@src/a.ts"))
    }

    @Test fun diffLinesAreColouredByTheirSign() {
        assertEquals(
            listOf(DiffLineKind.Plain, DiffLineKind.Plain, DiffLineKind.Plain, DiffLineKind.Removed, DiffLineKind.Added, DiffLineKind.Plain),
            listOf("--- a/x", "+++ b/x", "@@ -1 +1 @@", "-old", "+new", " same").map(::diffLineKind),
        )
    }

    @Test fun repeatedKeysStillMakeDistinctRows() {
        assertEquals(listOf("a", "b", "a#1", "a#2"), rowKeys(listOf(prompt("a"), reply("b"), prompt("a"), prompt("a"))))
    }

    private fun command(name: String, skill: Boolean = true, origin: CommandOrigin = CommandOrigin.Project, description: String? = null, arguments: String? = null) =
        HarnessCommand(name, "/$name", description, arguments, emptyList(), skill, origin)

    @Test fun theCommandsReadFromTheWire() {
        val read = harnessCommands(MobileWireFixtures.obj("uplink_commands"))
        assertEquals("/", read.menuKeys)
        assertEquals(HarnessCommand("ship", "/ship", "Ship it", "<env>", listOf("release"), true, CommandOrigin.Project), read.commands[0])
        assertEquals(CommandOrigin.BuiltIn, read.commands[1].origin)
        assertFalse(read.commands[1].skill)
    }

    @Test fun aSlashOpensTheMenuAndOnlySkillsAreOfferedInsideAMessage() {
        assertEquals(CommandMention(0, "sh", skillsOnly = false, opening = true), commandMentionAt("/sh", 3))
        assertEquals(CommandMention(4, "", skillsOnly = true, opening = false), commandMentionAt("use /", 5))
        assertEquals(CommandMention(0, "sh", skillsOnly = true, opening = true), commandMentionAt("\$sh", 3))
        listOf("/src/main", "a/b", "costs $5", "/ship it").forEach { assertNull(it, commandMentionAt(it, it.length)) }
        val all = listOf(command("verify-ui"), command("compact", skill = false, origin = CommandOrigin.BuiltIn), command("ui"), command("x", description = "For the ui kit"))
        fun names(text: String) = matchingCommands(all, commandMentionAt(text, text.length)!!).map { it.name }
        assertEquals(listOf("verify-ui", "compact", "ui", "x"), names("/"))
        assertEquals(listOf("verify-ui", "ui", "x"), names("use /"))
        assertEquals(listOf("ui", "verify-ui"), names("/ui"))
    }

    @Test fun commandsTheAgentOwnsShowTheTerminalAndKnownSkillsDoNot() {
        val all = listOf(command("ship", arguments = "<env>"), command("compact", skill = false, origin = CommandOrigin.BuiltIn))
        assertEquals(
            listOf(false, true, true, false, false, false),
            listOf("/ship prod", "/compact", "/model", "/src/main is broken", "\$ship", "Fix it").map { showsInTerminal(it, all) },
        )
        assertEquals("/ship <env>", commandHint("/ship ", all))
        assertNull(commandHint("/ship prod", all))
    }

    @Test fun theRoutesCarryTheirFieldsEscaped() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setBody(MobileWireFixtures.raw("node_uplink")))
            server.enqueue(MockResponse().setBody("""{"delivery":"queued"}"""))
            server.enqueue(MockResponse().setBody("""["src/a b.ts"]"""))
            server.enqueue(MockResponse().setBody(MobileWireFixtures.raw("uplink_commands")))
            server.enqueue(MockResponse().setResponseCode(409).setBody("""{"error":"This agent is not running."}"""))
            val api = BuildmeshApi(server.url("/").toString())
            try {
                assertEquals(fixture, api.nodeUplink(7, UplinkRequest("4f2a", "a-1", 120)))
                assertEquals("/api/nodes/7/uplink?revision=4f2a&since=a-1&turns=120", server.takeRequest().path)
                assertEquals(PromptState.Queued, api.sendUplinkPrompt(7, "Fix\nit", "key-1"))
                val sent = server.takeRequest()
                assertEquals("/api/nodes/7/uplink/prompts", sent.path)
                assertEquals("""{"text":"Fix\nit","key":"key-1"}""", sent.body.readUtf8())
                assertEquals(listOf("src/a b.ts"), api.uplinkFiles(7, "a b&?"))
                assertEquals("/api/nodes/7/uplink/files?q=a+b%26%3F", server.takeRequest().path)
                assertEquals("ship", api.uplinkCommands(7).commands.first().name)
                assertEquals("/api/nodes/7/uplink/commands", server.takeRequest().path)
                val refusal = runCatching { api.sendUplinkPrompt(7, "x", "k") }.exceptionOrNull() as Exception
                assertEquals("This agent is not running.", friendlyError(refusal))
            } finally { api.close() }
        }
    }
}
