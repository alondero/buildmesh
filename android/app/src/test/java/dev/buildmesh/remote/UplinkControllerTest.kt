package dev.buildmesh.remote

import java.io.IOException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.*
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class UplinkControllerTest {
    private class FakeBackend : UplinkBackend {
        val asked = mutableListOf<UplinkRequest>()
        val sent = mutableListOf<Pair<String, String>>()
        var status = "running"
        var entries: List<UplinkEntry> = listOf(UplinkEntry.Prompt("a", "Start"))
        var readFailure: Exception? = null
        var sendFailure: Exception? = null
        var delivery = PromptState.Sent
        var hold: CompletableDeferred<Unit>? = null

        override suspend fun nodeUplink(nodeId: Long, request: UplinkRequest): NodeUplink {
            asked += request
            readFailure?.let { throw it }
            return NodeUplink(UplinkMeta(status, 0, revision = "r", hasEarlier = true), entries)
        }
        override suspend fun sendUplinkPrompt(nodeId: Long, text: String, key: String): PromptState {
            sent += text to key
            hold?.await()
            sendFailure?.let { throw it }
            return delivery
        }
        override suspend fun uplinkFiles(nodeId: Long, query: String): List<String> = throw IOException("offline")
        var commands: HarnessCommands? = null
        override suspend fun uplinkCommands(nodeId: Long): HarnessCommands = commands ?: throw IOException("offline")
    }

    private class MemoryDrafts : UplinkDrafts {
        val saved = mutableMapOf<String, String>()
        private val keys = mutableMapOf<JsonObject, String>()
        private var minted = 0
        override fun draft(key: String) = saved[key].orEmpty()
        override fun saveDraft(key: String, value: String) { saved[key] = value }
        override fun operationKey(submission: JsonObject) = keys.getOrPut(submission) { "key-${++minted}" }
        override fun settleOperation(submission: JsonObject) { keys.remove(submission) }
    }

    private val backend = FakeBackend()
    private val drafts = MemoryDrafts()
    private var rejected = 0

    private fun TestScope.controller() = UplinkController(backgroundScope, { backend }, drafts, { rejected++ }, { testScheduler.currentTime })
    private fun UplinkController.box() = outboxes.value[7L] ?: UplinkOutbox()

    @Test fun pollsFastWhileWorkingAndSlowlyOtherwiseUntilTheScreenIsGone() = runTest {
        val uplinks = controller()
        val screen = launch { uplinks.follow(7) }
        runCurrent()
        assertEquals(1, backend.asked.size)
        advanceTimeBy(1_501)
        assertEquals(2, backend.asked.size)
        assertEquals("r", backend.asked[1].revision)
        backend.status = "ready"
        advanceTimeBy(1_500)
        assertEquals(3, backend.asked.size)
        advanceTimeBy(4_900)
        assertEquals(3, backend.asked.size)
        advanceTimeBy(200)
        assertEquals(4, backend.asked.size)
        screen.cancel()
        advanceTimeBy(20_000)
        assertEquals(4, backend.asked.size)
    }

    @Test fun aCommandTheAgentOwnsShowsItsTerminalUntilTheConversationMovesOn() = runTest {
        val uplinks = controller()
        val screen = launch { uplinks.follow(7) }
        runCurrent()
        uplinks.typed(7, "/model")
        uplinks.send(7)
        runCurrent()
        assertEquals(TerminalPanel("/model", "a"), uplinks.box().panel)
        assertEquals(emptyList<PendingPrompt>(), uplinks.box().pending)
        uplinks.typed(7, "Go on")
        uplinks.send(7)
        runCurrent()
        assertEquals(PANEL_WARNING, uplinks.box().error)
        assertEquals(1, backend.sent.size)
        uplinks.send(7)
        runCurrent()
        assertEquals("Go on", backend.sent.last().first)
        assertNull(uplinks.box().panel)
        uplinks.openPanel(7)
        backend.entries += UplinkEntry.Prompt("b", "Go on")
        uplinks.refresh()
        runCurrent()
        assertEquals("A prompt sent before the panel opened does not close it", 1, uplinks.box().panel?.waiting)
        backend.entries += UplinkEntry.Prompt("c", "Typed in the terminal")
        uplinks.refresh()
        runCurrent()
        assertNull(uplinks.box().panel)
        screen.cancel()
    }

    @Test fun aDesktopWithoutTheCommandRouteLeavesTheMenuEmpty() = runTest {
        val uplinks = controller()
        uplinks.loadCommands(7)
        assertEquals(HarnessCommands(), uplinks.box().commands)
        backend.commands = HarnessCommands(listOf(HarnessCommand("ship", "/ship", null, null, emptyList(), true, CommandOrigin.Project)), "/")
        uplinks.loadCommands(7)
        backend.commands = null
        uplinks.loadCommands(7)
        assertEquals("/", uplinks.box().commands?.menuKeys)
    }

    @Test fun aPanelOpenedBeforeTheFirstReadingWaitsForTheNextPrompt() = runTest {
        val uplinks = controller()
        uplinks.openPanel(7)
        val screen = launch { uplinks.follow(7) }
        runCurrent()
        assertEquals(TerminalPanel(null, "a"), uplinks.box().panel)
        screen.cancel()
    }

    @Test fun theFirstPromptOfAnEmptyConversationPutsTheTerminalAway() = runTest {
        backend.entries = emptyList()
        val uplinks = controller()
        val screen = launch { uplinks.follow(7) }
        runCurrent()
        uplinks.typed(7, "/init")
        uplinks.send(7)
        backend.entries = listOf(UplinkEntry.Prompt("a", "/init"))
        runCurrent()
        assertNull(uplinks.box().panel)
        screen.cancel()
    }

    @Test fun textLeftInTheTerminalBringsTheTerminalBack() = runTest {
        backend.sendFailure = ApiException(503, "The node's input box may hold unsent text.")
        val uplinks = controller()
        uplinks.typed(7, "Go on")
        uplinks.send(7)
        runCurrent()
        assertEquals(true, uplinks.box().panel?.warned)
        assertEquals("Go on", uplinks.box().draft)
    }

    @Test fun aRefusedCommandPutsItsTerminalAway() = runTest {
        backend.sendFailure = IOException("offline")
        val uplinks = controller()
        uplinks.typed(7, "/model")
        uplinks.send(7)
        runCurrent()
        assertNull(uplinks.box().panel)
        assertEquals("/model", uplinks.box().draft)
    }

    @Test fun aTurnBoundaryReadsTheWholeWindowAtOnce() = runTest {
        backend.status = "ready"
        val uplinks = controller()
        val screen = launch { uplinks.follow(7) }
        runCurrent()
        uplinks.refresh(whole = true)
        runCurrent()
        assertEquals(listOf(null, null), backend.asked.map { it.revision })
        uplinks.refresh()
        runCurrent()
        assertEquals("r", backend.asked.last().revision)
        screen.cancel()
    }

    @Test fun loadEarlierAsksForMoreTurnsAndStopsAtTheLimit() = runTest {
        val uplinks = controller()
        val screen = launch { uplinks.follow(7) }
        runCurrent()
        assertTrue(uplinks.reading.value.canLoadEarlier)
        uplinks.loadEarlier()
        assertTrue(uplinks.reading.value.loadingEarlier)
        runCurrent()
        assertFalse(uplinks.reading.value.loadingEarlier)
        assertEquals(UplinkRequest(null, null, 120), backend.asked.last())
        repeat(3) { uplinks.loadEarlier(); runCurrent() }
        assertEquals(UPLINK_MAX_TURNS, backend.asked.last().turns)
        assertFalse(uplinks.reading.value.canLoadEarlier)
        screen.cancel()
    }

    @Test fun aFailedReadKeepsTheLastReadingAndARejectedOneUnpairs() = runTest {
        val uplinks = controller()
        val screen = launch { uplinks.follow(7) }
        runCurrent()
        backend.readFailure = IOException("gone")
        uplinks.refresh(); runCurrent()
        assertEquals(1, uplinks.reading.value.uplink!!.entries.size)
        assertTrue(uplinks.reading.value.error.startsWith("Cannot reach the desktop."))
        backend.readFailure = ApiException(401, "no")
        uplinks.refresh(); runCurrent()
        assertEquals(1, rejected)
        screen.cancel()
    }

    @Test fun aSentPromptShowsAtOnceAndLeavesWhenTheTranscriptHasIt() = runTest {
        val uplinks = controller()
        val screen = launch { uplinks.follow(7) }
        runCurrent()
        backend.hold = CompletableDeferred()
        uplinks.typed(7, "  Next step \n")
        uplinks.send(7)
        assertEquals("", uplinks.box().draft)
        assertEquals(listOf(PromptState.Sending), uplinks.box().pending.map { it.state })
        runCurrent()
        uplinks.typed(7, "And then")
        uplinks.send(7)
        assertEquals("One send at a time", 1, backend.sent.size)
        backend.delivery = PromptState.Queued
        backend.hold!!.complete(Unit)
        runCurrent()
        assertEquals(listOf(PromptState.Queued), uplinks.box().pending.map { it.state })
        assertEquals("a", uplinks.box().pending.single().after)
        assertEquals("Typing during a send is kept", "And then", uplinks.box().draft)
        backend.entries += UplinkEntry.Prompt("b", "Next step")
        uplinks.refresh(); runCurrent()
        assertTrue(uplinks.box().pending.isEmpty())
        screen.cancel()
    }

    @Test fun aChosenAnswerJoinsTheDraft() = runTest {
        val uplinks = controller()
        drafts.saveDraft("reply-7", "First thought")
        uplinks.answer(7, "Yes", listOf("Yes", "No"))
        assertEquals("First thought\nYes", uplinks.box().draft)
        uplinks.replaceDraft(7, "Yes")
        uplinks.answer(7, "No", listOf("Yes", "No"))
        assertEquals("No", uplinks.box().draft)
    }

    @Test fun aRetryOfTheSameDraftKeepsItsKeyAndTheNextMessageGetsANewOne() = runTest {
        val uplinks = controller()
        uplinks.open(7)
        backend.sendFailure = ApiException(503, "Nothing was sent; try again.")
        uplinks.typed(7, "Fix it")
        uplinks.send(7); runCurrent()
        assertEquals("Fix it", uplinks.box().draft)
        assertEquals("Fix it", drafts.draft("reply-7"))
        assertEquals("Nothing was sent; try again.", uplinks.box().error)
        assertTrue(uplinks.box().pending.isEmpty())
        backend.sendFailure = null
        uplinks.send(7); runCurrent()
        assertEquals("", uplinks.box().error)
        assertEquals("", drafts.draft("reply-7"))
        uplinks.typed(7, "Fix it")
        uplinks.send(7); runCurrent()
        assertEquals(listOf("key-1", "key-1", "key-2"), backend.sent.map { it.second })
    }

    @Test fun aSendCutOffWithTheAppGivesItsTextBack() = runTest {
        val first = controller()
        first.open(7)
        backend.hold = CompletableDeferred()
        first.typed(7, "Long prompt")
        first.send(7); runCurrent()
        first.reset()
        val second = controller()
        second.open(7)
        assertEquals("Long prompt", second.box().draft)
        backend.hold = null
        second.send(7); runCurrent()
        assertEquals("The retry is the same message", 1, backend.sent.map { it.second }.distinct().size)
    }

    @Test fun aChoiceFillsTheDraftWithoutSendingAndOpeningReadsTheSavedOne() = runTest {
        val uplinks = controller()
        uplinks.replaceDraft(7, "Wait for the RC")
        runCurrent()
        assertTrue(backend.sent.isEmpty())
        assertEquals("Wait for the RC", drafts.draft("reply-7"))
        drafts.saveDraft("reply-8", "Saved earlier")
        uplinks.open(8)
        assertEquals("Saved earlier", uplinks.outboxes.value[8L]!!.draft)
    }

    @Test fun anUnreadableFileListOffersNothing() = runTest {
        assertEquals(emptyList<String>(), controller().files(7, "a"))
    }
}
