package dev.buildmesh.remote

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class JumpSearchTest {
    private fun obj(source: String) = Json.parseToJsonElement(source).let { it as kotlinx.serialization.json.JsonObject }

    private val meshes = listOf(
        obj("""{"id":1,"name":"Buildmesh","path":"/repo/buildmesh"}"""),
        obj("""{"id":2,"name":"Website","path":"/repo/website"}"""),
    )
    private val nodes = listOf(
        obj("""{"id":7,"mesh_id":1,"name":"Fix deadline","branch":"feat/deadline","provider":"claude","status":"running"}"""),
        obj("""{"id":8,"mesh_id":2,"name":"Archived","branch":"main","provider":"claude","status":"archived"}"""),
    )
    private val issues = mapOf(
        1L to listOf(obj("""{"number":42,"title":"Fix deadline","labels":["bug"]}""")),
    )
    private val pulls = mapOf(
        1L to listOf(
            PhonePullRequest(
                number = 7,
                title = "Ship deadline",
                url = "https://github.com/octo/repo/pull/7",
                head = "feat/deadline",
                headRepo = "https://github.com/octo/repo.git",
                state = "open",
                draft = false,
                mergeable = true,
                mergeState = "clean",
                checks = "success",
                review = "approved",
                headSha = "abc",
                headOwner = "octo",
            ),
        ),
    )

    @Test fun buildIndexCoversMeshesIssuesPullsAndOpenAgents() {
        val entries = buildJumpEntries(meshes, nodes, issues, pulls)
        assertEquals(
            listOf("mesh:1", "mesh:2", "node:7", "issue:1:42", "pull:1:7"),
            entries.map { it.id },
        )
        assertTrue(entries.none { it.id == "node:8" })
        assertEquals("#42 Fix deadline", entries.first { it.id == "issue:1:42" }.title)
        assertEquals("/repo/website", entries.first { it.id == "mesh:2" }.subtitle)
    }

    @Test fun searchReachesEachDomainAndRequiresEveryTerm() {
        val entries = buildJumpEntries(meshes, nodes, issues, pulls)
        assertEquals(listOf("mesh:2"), searchJumpEntries(entries, "website").map { it.id })
        assertEquals(listOf("issue:1:42"), searchJumpEntries(entries, "#42").map { it.id })
        assertEquals(listOf("pull:1:7"), searchJumpEntries(entries, "ship deadline").map { it.id })
        assertEquals(
            listOf("issue:1:42", "pull:1:7", "node:7").toSet(),
            searchJumpEntries(entries, "deadline").map { it.id }.toSet(),
        )
        assertTrue(searchJumpEntries(entries, "ship website").isEmpty())
        assertTrue(searchJumpEntries(entries, "   ").isEmpty())
    }

    @Test fun searchCapKeepsTheResultBounded() {
        val entries = buildJumpEntries(meshes, nodes, issues, pulls)
        assertEquals(2, searchJumpEntries(entries, "deadline", limit = 2).size)
    }
}

class DisplayPreferencesTest {
    @Test fun textScaleClampsToTheSelectableRange() {
        assertEquals(100, normaliseTextScale(20))
        assertEquals(150, normaliseTextScale(400))
        assertEquals(130, normaliseTextScale(130))
        assertEquals(100, TEXT_SCALE_MIN)
        assertEquals(150, TEXT_SCALE_MAX)
        assertEquals(10, TEXT_SCALE_STEP)
        assertEquals(100, TEXT_SCALE_DEFAULT)
    }

    @Test fun systemAppearanceFollowsThePhoneAndExplicitChoicesWin() {
        assertTrue(isLightTheme(ThemeChoice.System, systemInDarkTheme = false))
        assertFalse(isLightTheme(ThemeChoice.System, systemInDarkTheme = true))
        assertTrue(isLightTheme(ThemeChoice.Light, systemInDarkTheme = true))
        assertFalse(isLightTheme(ThemeChoice.Dark, systemInDarkTheme = false))
    }

    @Test fun beforeTypingTheAgentsComeFirstThenTheMeshes() {
        fun entry(id: String, category: String) = JumpEntry(id, category, id, "")
        val entries = listOf(entry("mesh", "mesh"), entry("node", "node"), entry("issue", "issue"), entry("pull", "pull"))
        assertEquals(listOf("node", "mesh"), jumpSuggestions(entries).map { it.id })
    }
}
