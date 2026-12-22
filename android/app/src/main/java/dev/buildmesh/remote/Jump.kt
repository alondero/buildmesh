package dev.buildmesh.remote

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.serialization.json.JsonObject

data class JumpEntry(
    val id: String,
    val category: String,
    val title: String,
    val subtitle: String,
    val meshId: Long? = null,
    val number: Long? = null,
)

fun jumpCategoryLabel(category: String): String = when (category) {
    "mesh" -> "Mesh"
    "issue" -> "Issue"
    "pull" -> "Pull request"
    "node" -> "Agent"
    else -> category
}

fun buildJumpEntries(
    meshes: List<JsonObject>,
    nodes: List<JsonObject>,
    issues: Map<Long, List<JsonObject>>,
    pulls: Map<Long, List<PhonePullRequest>>,
): List<JumpEntry> {
    val meshNames = meshes.associate { it.number("id") to it.text("name") }
    val entries = mutableListOf<JumpEntry>()
    meshes.forEach { mesh ->
        val id = mesh.number("id")
        entries += JumpEntry(
            id = "mesh:$id",
            category = "mesh",
            title = mesh.text("name"),
            subtitle = mesh.text("path"),
            meshId = id,
        )
    }
    nodes.filter { it.text("status") != "archived" }.forEach { node ->
        val id = node.number("id")
        val meshName = meshNames[node.number("mesh_id")].orEmpty()
        entries += JumpEntry(
            id = "node:$id",
            category = "node",
            title = node.text("name"),
            subtitle = listOf(meshName, node.text("branch")).filter { it.isNotBlank() }.joinToString(" · "),
            number = id,
        )
    }
    issues.forEach { (meshId, rows) ->
        val meshName = meshNames[meshId].orEmpty()
        rows.forEach { issue ->
            val number = issue.number("number")
            entries += JumpEntry(
                id = "issue:$meshId:$number",
                category = "issue",
                title = "#$number ${issue.text("title")}",
                subtitle = meshName,
                meshId = meshId,
                number = number,
            )
        }
    }
    pulls.forEach { (meshId, rows) ->
        val meshName = meshNames[meshId].orEmpty()
        rows.forEach { pull ->
            entries += JumpEntry(
                id = "pull:$meshId:${pull.number}",
                category = "pull",
                title = "#${pull.number} ${pull.title}",
                subtitle = meshName,
                meshId = meshId,
                number = pull.number,
            )
        }
    }
    return entries
}

fun searchJumpEntries(entries: List<JumpEntry>, query: String, limit: Int = 40): List<JumpEntry> {
    val tokens = query.trim().lowercase().split(Regex("\\s+")).filter { it.isNotEmpty() }
    if (tokens.isEmpty()) return emptyList()
    return entries.asSequence().filter { entry ->
        val haystack = (entry.title + " " + entry.subtitle + " " + jumpCategoryLabel(entry.category)).lowercase()
        tokens.all { haystack.contains(it) }
    }.take(limit).toList()
}

private data class MeshJumpFetch(
    val id: Long,
    val issues: List<JsonObject>?,
    val pulls: List<PhonePullRequest>?,
    val failures: List<String>,
    val rejected: ApiException?,
)

private suspend fun fetchMeshJump(api: BuildmeshApi, mesh: JsonObject): MeshJumpFetch {
    val id = mesh.number("id")
    val name = mesh.text("name")
    val failures = mutableListOf<String>()
    var issues: List<JsonObject>? = null
    var pulls: List<PhonePullRequest>? = null
    var rejected: ApiException? = null
    try {
        issues = issueItems(api.get("/api/meshes/$id/issues")).map { it.obj() }
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        if (e is ApiException && e.sessionRejected) rejected = e
        else failures += "Could not load issues for $name: ${friendlyError(e)}"
    }
    if (rejected == null) {
        try {
            pulls = pullFeed(api.get("/api/meshes/$id/pulls?state=open")).items
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (e is ApiException && e.sessionRejected) rejected = e
            else failures += "Could not load pull requests for $name: ${friendlyError(e)}"
        }
    }
    return MeshJumpFetch(id, issues, pulls, failures, rejected)
}
@Composable
fun JumpScreen(
    api: BuildmeshApi,
    state: RemoteState,
    vm: BuildmeshViewModel,
    openNode: (Long) -> Unit,
    openMesh: (Long) -> Unit,
    openIssue: (Long, Long) -> Unit,
    openPull: (Long, Long) -> Unit,
) {
    var query by remember { mutableStateOf("") }
    var entries by remember { mutableStateOf<List<JumpEntry>>(emptyList()) }
    var loading by remember { mutableStateOf(true) }
    var error by remember { mutableStateOf("") }
    var partialErrors by remember { mutableStateOf<List<String>>(emptyList()) }
    var reload by remember { mutableIntStateOf(0) }

    LaunchedEffect(api, state.loaded, reload) {
        loading = true
        error = ""
        partialErrors = emptyList()
        val issues = mutableMapOf<Long, List<JsonObject>>()
        val pulls = mutableMapOf<Long, List<PhonePullRequest>>()
        val failures = mutableListOf<String>()
        try {
            val fetched = coroutineScope {
                state.meshes.map { mesh -> async { fetchMeshJump(api, mesh) } }.awaitAll()
            }
            val rejected = fetched.firstNotNullOfOrNull { it.rejected }
            if (rejected != null) {
                vm.report(rejected)
                return@LaunchedEffect
            }
            fetched.forEach { result ->
                result.issues?.let { issues[result.id] = it }
                result.pulls?.let { pulls[result.id] = it }
                failures += result.failures
            }
            entries = buildJumpEntries(state.meshes, state.nodes, issues, pulls)
            partialErrors = failures
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            error = friendlyError(e)
        } finally {
            loading = false
        }
    }

    val results = remember(entries, query) { searchJumpEntries(entries, query) }
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        OutlinedTextField(
            colors = buildmeshTextFieldColors(),
            value = query,
            onValueChange = { query = it },
            label = { Text("Jump to") },
            placeholder = { Text("Search meshes, issues, PRs, agents") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth().testTag("jump-search"),
        )
        if (loading && entries.isEmpty()) Text("Loading…", color = MeshColors.secondary)
        if (error.isNotEmpty()) {
            Text(error, color = MeshColors.amberStrong)
            MeshTextButton(onClick = { reload++ }) { Text("Retry") }
        }
        partialErrors.forEach { Text(it, color = MeshColors.amberStrong) }
        if (query.isBlank()) {
            Text("Type to jump to a mesh, an issue, a pull request or an agent.", color = MeshColors.secondary)
        } else if (!loading && results.isEmpty()) {
            Text("No matches for “${query.trim()}”.", color = MeshColors.secondary)
        }
        results.forEach { entry ->
            Card(
                colors = CardDefaults.cardColors(containerColor = MeshColors.card),
                modifier = Modifier.fillMaxWidth().clickable {
                    when (entry.category) {
                        "mesh" -> entry.meshId?.let(openMesh)
                        "issue" -> if (entry.meshId != null && entry.number != null) openIssue(entry.meshId, entry.number)
                        "pull" -> if (entry.meshId != null && entry.number != null) openPull(entry.meshId, entry.number)
                        else -> entry.number?.let(openNode)
                    }
                }.testTag("jump-result-${entry.id}"),
            ) {
                Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(entry.title, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Medium)
                    val detail = listOf(jumpCategoryLabel(entry.category), entry.subtitle).filter { it.isNotBlank() }.joinToString(" · ")
                    Text(detail, style = MaterialTheme.typography.bodySmall, color = MeshColors.secondary)
                }
            }
        }
        OutlinedButton(
            colors = buildmeshSecondaryButtonColors(),
            shape = MaterialTheme.shapes.small,
            enabled = !loading,
            onClick = { reload++ },
            modifier = Modifier.fillMaxWidth(),
        ) { Text(if (loading) "Refreshing…" else "Refresh") }
    }
}
