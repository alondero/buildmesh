package dev.buildmesh.remote

import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class ProviderMarksTest {
    private fun drawable(id: String, brand: String = "") = providerMark(id, brand)?.drawable

    @Test fun theBrandTheDesktopNamesWinsOverTheProviderId() {
        assertEquals(R.drawable.provider_minimax, drawable("claude", "minimax"))
    }

    @Test fun aProxiedProviderShowsItsOwnMark() {
        assertEquals(R.drawable.provider_minimax, drawable("claude:minimax"))
    }

    @Test fun claudeCloudShowsTheClaudeMark() {
        assertEquals(R.drawable.provider_anthropic, drawable("claude-cloud", "claude-cloud"))
    }

    @Test fun aPlatformVariantSharesItsHarnessMark() {
        val codex = R.drawable.provider_codex
        listOf("codex", "codex-wsl", "codex-wsl-3f2a", "codex-windows").forEach { assertEquals(it, codex, drawable(it)) }
    }

    @Test fun anUnknownProviderHasNoMark() {
        assertNull(providerMark("something-new", ""))
        assertNotNull(providerMark("terminal", ""))
    }

    @Test fun theProviderIsNamedAsTheDesktopNamesIt() {
        val providers = Json.parseToJsonElement("""[{"id":"codex","label":"Codex"}]""").objects()
        fun label(node: String) = nodeProviderLabel(Json.parseToJsonElement(node).obj(), providers)
        assertEquals("MiniMax", label("""{"provider":"claude","launch_configuration":{"id":"x","name":"MiniMax"}}"""))
        assertEquals("Codex", label("""{"provider":"codex"}"""))
        assertEquals("gone", label("""{"provider":"gone"}"""))
    }

    @Test fun anArchivedSessionShowsItsAgeNotARawTimestamp() {
        val now = 1_767_225_600_000L + 3 * 3_600_000L + 120_000L
        fun detail(session: String) = archiveDetail(Json.parseToJsonElement(session).obj(), now)
        assertEquals("topic · 3h ago", detail("""{"branch":"topic","timestamp":"2026-01-01T00:00:00Z"}"""))
        assertEquals("topic", detail("""{"branch":"topic","timestamp":""}"""))
        assertEquals("topic · yesterday", detail("""{"branch":"topic","timestamp":"yesterday"}"""))
    }
}
