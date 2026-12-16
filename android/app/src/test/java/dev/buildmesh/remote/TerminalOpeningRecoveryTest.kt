package dev.buildmesh.remote

import kotlinx.coroutines.launch
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class TerminalOpeningRecoveryTest {
    @Test fun stalledRendererIsReportedOnlyAfterTheTimeout() = runTest {
        var result: Boolean? = null
        backgroundScope.launch { result = awaitTerminalOpeningStall({ false }, { "" }) }

        advanceTimeBy(TERMINAL_OPEN_TIMEOUT_MS - 1)
        runCurrent()
        assertNull(result)

        advanceTimeBy(1)
        runCurrent()
        assertEquals(true, result)
    }

    @Test fun readinessWhenTheTimeoutEndsSuppressesTheStall() = runTest {
        var ready = false
        var result: Boolean? = null
        backgroundScope.launch { result = awaitTerminalOpeningStall({ ready }, { "" }) }

        advanceTimeBy(TERMINAL_OPEN_TIMEOUT_MS - 1)
        runCurrent()
        ready = true
        advanceTimeBy(1)
        runCurrent()

        assertEquals(false, result)
    }

    @Test fun socketStatusWhenTheTimeoutEndsSuppressesTheStall() = runTest {
        var status = ""
        var result: Boolean? = null
        backgroundScope.launch { result = awaitTerminalOpeningStall({ false }, { status }) }

        advanceTimeBy(TERMINAL_OPEN_TIMEOUT_MS - 1)
        runCurrent()
        status = "Connecting…"
        advanceTimeBy(1)
        runCurrent()

        assertEquals(false, result)
    }
}
