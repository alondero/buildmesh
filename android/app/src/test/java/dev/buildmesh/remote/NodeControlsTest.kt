package dev.buildmesh.remote

import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class NodeControlsTest {
    private val providers = MobileWireFixtures.array("providers").map { it.jsonObject }

    private fun node(
        provider: String,
        status: String = "error",
        cliSessionId: String? = null,
        launchConfiguration: JsonObject? = null,
    ) = buildJsonObject {
        put("id", 7)
        put("provider", provider)
        put("status", status)
        put("cli_session_id", cliSessionId?.let(::JsonPrimitive) ?: JsonNull)
        if (launchConfiguration != null) put("launch_configuration", launchConfiguration)
    }

    @Test fun restartIsOfferedOnlyWhenTheHarnessSupportsResume() {
        assertTrue(canRestartNode(node("claude", "error"), providers))
        assertFalse(canRestartNode(node("terminal", "error"), providers))
        assertFalse(canRestartNode(node("claude", "idle"), providers))
    }

    @Test fun resumeNeedsASuspendedNodeWithACapturedSessionAndResumeSupport() {
        assertTrue(canResumeNode(node("claude", "suspended", "session-1"), providers))
        assertFalse(canResumeNode(node("claude", "suspended", "  "), providers))
        assertFalse(canResumeNode(node("claude", "suspended", null), providers))
        assertFalse(canResumeNode(node("terminal", "suspended", "session-1"), providers))
        assertFalse(canResumeNode(node("claude", "error", "session-1"), providers))
    }

    @Test fun launchConfigurationIdsResolveTheHarnessRow() {
        val saved = buildJsonObject {
            put("id", "launch/405f11ec")
            putJsonObject("resolved") {
                putJsonObject("harness") { put("id", "claude"); put("harness", "claude") }
            }
        }
        val savedNode = node("unknown-provider", "error", launchConfiguration = saved)
        assertEquals("launch/405f11ec", providerForNode(savedNode, providers)?.text("id"))
        assertTrue(supportsResumeForNode(savedNode, providers))
        val resolved = buildJsonObject {
            putJsonObject("resolved") {
                putJsonObject("harness") { put("id", "claude"); put("harness", "claude") }
            }
        }
        assertTrue(supportsResumeForNode(node("unknown-provider", launchConfiguration = resolved), providers))
    }

    @Test fun anUnknownHarnessOrAnEmptyProviderListFailsClosed() {
        val unknown = node("mystery", "error")
        assertNull(providerForNode(unknown, providers))
        assertFalse(supportsResumeForNode(unknown, providers))
        assertFalse(canRestartNode(unknown, providers))
        assertFalse(canRestartNode(node("claude", "error"), emptyList()))
        val incomplete = listOf(Json.parseToJsonElement("""{"id":"claude","harness_id":"claude"}""").jsonObject)
        assertFalse(supportsResumeForNode(node("claude", "error"), incomplete))
    }
}
