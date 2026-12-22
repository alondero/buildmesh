package dev.buildmesh.remote

import java.io.IOException
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.SSLPeerUnverifiedException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class StaleWorkspaceTest {
    @Test fun theLineSaysWhenTheWorkspaceWasLastRead() {
        assertEquals("Desktop unreachable · updated ${formatElapsed(180_000)} ago", staleWorkspaceCopy(1_000_000, 1_180_000))
        assertEquals("Desktop unreachable", staleWorkspaceCopy(0, 1_180_000))
        assertEquals("Unreachable · 3h ago", staleWorkspaceCopy(1_000_000, 1_000_000 + 11_000_000, brief = true))
    }

    @Test fun onlyAFailureToReachTheDesktopMakesTheWorkspaceStale() {
        assertTrue(IOException("connection refused").isNetworkFailure)
        assertFalse(SSLHandshakeException("pin mismatch").isNetworkFailure)
        assertFalse(SSLPeerUnverifiedException("other host").isNetworkFailure)
        assertFalse(ApiException(403, "refused").isNetworkFailure)
        assertFalse(ApiException(500, "failed").isNetworkFailure)
        assertFalse(IllegalStateException("bad body").isNetworkFailure)
    }
}
