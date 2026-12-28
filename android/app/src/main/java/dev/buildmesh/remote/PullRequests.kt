package dev.buildmesh.remote

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.serialization.json.*

// Fields follow GitHubPullRequestFeed / GitHubPullRequest in src/types/generated.
data class PhonePullRequest(val number: Long, val title: String, val url: String, val head: String,
    val headRepo: String, val state: String, val draft: Boolean, val mergeable: Boolean?,
    val mergeState: String, val checks: String?, val review: String?, val headSha: String,
    val headOwner: String) {
    val canMerge get() = state == "open" && !draft && mergeable == true &&
        mergeState in setOf("clean", "has_hooks", "unstable") &&
        checks !in setOf("failure", "error", "pending", "expected") && review !in setOf("changes_requested", "review_required")
    val mergeLabel get() = when {
        draft -> "Draft"
        mergeable == null -> "Checking mergeability"
        mergeable == false || mergeState == "dirty" -> "Conflicts"
        mergeState == "blocked" -> "Blocked by required checks or reviews"
        mergeState == "behind" -> "Branch is behind base"
        mergeState == "unstable" -> "Checks need attention"
        mergeState in setOf("clean", "has_hooks") -> "Mergeable"
        else -> "Mergeability unknown"
    }
}

data class PhonePullFeed(val items: List<PhonePullRequest>, val complete: Boolean, val returned: Long,
    val total: Long?, val reason: String)

private data class SharedBranchPullSpawn(val pr: PhonePullRequest, val option: JsonObject?, val message: String)

fun pullFeed(response: JsonElement): PhonePullFeed {
    val obj = response.obj()
    val completeness = obj.objectAt("completeness") ?: unexpectedResponse("pull requests")
    val complete = (completeness["complete"] as? JsonPrimitive)?.booleanOrNull ?: unexpectedResponse("pull requests")
    val items = (obj["items"] as? JsonArray ?: unexpectedResponse("pull requests")).map { element ->
        val pr = element.obj()
        val number = pr.number("number").takeIf { it > 0 } ?: unexpectedResponse("pull request")
        val draft = (pr["draft"] as? JsonPrimitive)?.booleanOrNull ?: unexpectedResponse("pull request")
        val mergeable = when (val value = pr["mergeable"]) {
            null, JsonNull -> null
            else -> (value as? JsonPrimitive)?.booleanOrNull ?: unexpectedResponse("mergeability")
        }
        PhonePullRequest(number, pr.text("title"), pr.text("url"), pr.text("head_ref"),
            pr.text("head_repo_clone_url"), pr.text("state"), draft, mergeable, pr.text("mergeable_state"),
            (pr["checks_state"] as? JsonPrimitive)?.contentOrNull,
            (pr["review_decision"] as? JsonPrimitive)?.contentOrNull,
            pr.text("head_sha"), pr.text("head_repo_owner"))
    }
    return PhonePullFeed(items, complete, completeness.number("returned"),
        (completeness["reported_total"] as? JsonPrimitive)?.longOrNull, completeness.text("incomplete_reason"))
}

fun nodePulls(feed: PhonePullFeed, branch: String) = feed.items.filter {
    branch.isNotEmpty() && it.head == branch && it.headRepo == it.url.substringBefore("/pull/") + ".git"
}

fun checkedMergeability(pr: PhonePullRequest, response: JsonElement): PhonePullRequest {
    val obj = response.obj()
    val mergeable = when (val value = obj["mergeable"]) {
        JsonNull -> null
        else -> (value as? JsonPrimitive)?.booleanOrNull ?: unexpectedResponse("mergeability")
    }
    return pr.copy(mergeable = mergeable, mergeState = obj.text("mergeable_state"))
}

suspend fun BuildmeshApi.squashNodePull(meshId: Long, pr: PhonePullRequest) {
    check(pr.canMerge) { "This pull request cannot be merged yet." }
    val latest = checkedMergeability(pr, get("/api/meshes/$meshId/pulls/${pr.number}/mergeability"))
    check(latest.canMerge) { "This pull request is no longer mergeable. Refresh its status." }
    post("/api/meshes/$meshId/pulls/${pr.number}/merge", buildJsonObject { put("url", pr.url) })
}

@Composable
fun PullRequestsScreen(api: BuildmeshApi, meshId: Long, vm: BuildmeshViewModel, openNode: (Long) -> Unit, focusNumber: Long? = null) {
    val refresh = remember { ListingRefresh() }
    PullToRefreshList(refresh, Modifier.fillMaxSize()) {
        Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp)) {
            PullRequestsPanel(api, meshId, vm, openNode = openNode, refresh = refresh, focusNumber = focusNumber)
        }
    }
}

// `openNode` enables spawning from the mesh-wide list; a node's own panel
// shows that node's PR and offers merging instead.
//
// `refresh` is the panel's own reload state. The full-screen list owns it so
// its pull gesture can move it; a panel embedded in the node detail keeps
// its own and is refreshed by the app-bar action.
@Composable
fun PullRequestsPanel(api: BuildmeshApi, meshId: Long, vm: BuildmeshViewModel, nodeId: Long? = null, openNode: ((Long) -> Unit)? = null, refresh: ListingRefresh? = null, focusNumber: Long? = null) {
    val own = remember(refresh) { refresh ?: ListingRefresh() }
    key(api, meshId, nodeId, focusNumber) { OwnedPullRequestsPanel(api, meshId, vm, nodeId, own, openNode, focusNumber) }
}

@Composable
private fun OwnedPullRequestsPanel(api: BuildmeshApi, meshId: Long, vm: BuildmeshViewModel, nodeId: Long?, refresh: ListingRefresh, openNode: ((Long) -> Unit)?, focusNumber: Long?) {
    val state by vm.state.collectAsState()
    var closed by rememberSaveable { mutableStateOf(false) }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    var feed by remember(closed) { mutableStateOf<PhonePullFeed?>(null) }
    var branch by remember { mutableStateOf("") }
    var error by remember { mutableStateOf("") }
    var confirming by remember { mutableStateOf<PhonePullRequest?>(null) }
    var sharedBranchSpawn by remember { mutableStateOf<SharedBranchPullSpawn?>(null) }
    var merging by remember { mutableStateOf(false) }
    LaunchedEffect(api, closed, refresh.reload, state.resourceRevision, lifecycle, merging) {
        if (merging) return@LaunchedEffect
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            while (true) {
                try {
                    val currentBranch = if (nodeId == null) "" else api.get("/api/agents/$nodeId/git/branch").obj().text("branch")
                    val next = pullFeed(api.get("/api/meshes/$meshId/pulls?state=${if (closed) "closed" else "open"}"))
                    confirming?.let { previous ->
                        if (currentBranch != branch || next.items.none { it.number == previous.number && it.canMerge && it == previous }) confirming = null
                    }
                    feed = next; branch = currentBranch; error = ""
                } catch (e: CancellationException) { throw e }
                catch (e: Exception) { feed = null; confirming = null; error = friendlyError(e); vm.report(e) }
                // The read landed, so a pull that asked for it can retire its
                // own indicator.
                refresh.settle()
                delay(10_000)
            }
        }
    }
    val allPrs = feed?.let { if (nodeId == null) it.items else nodePulls(it, branch) }.orEmpty()
    val prs = if (nodeId == null && focusNumber != null) allPrs.filter { it.number == focusNumber } else allPrs
    val options = launchOptions(state.providers, needsPrompt = true, includeUnavailable = true)
    val defaultName = meshReviewerName(state.meshes.firstOrNull { it.number("id") == meshId }, state.providers)
    // The desktop PR probe's `+`: the agent starts on the PR head with the
    // review prompt the desktop renders from its template.
    fun start(pr: PhonePullRequest, option: JsonObject?, confirmSharedBranch: Boolean = false) = vm.action { client ->
        try {
            val node = client.post("/api/meshes/$meshId/pulls/${pr.number}/spawn", pullSpawnBody(pr, option, confirmSharedBranch)).obj()
            vm.acceptNode(node); openNode?.invoke(node.number("id"))
        } catch (e: ApiException) {
            if (!confirmSharedBranch && e.status == 409 && e.message.orEmpty().startsWith("shared-active-branch:")) {
                sharedBranchSpawn = SharedBranchPullSpawn(pr, option, e.message.orEmpty())
            } else throw e
        }
    }
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (nodeId != null || focusNumber != null) Text(if (nodeId == null) "Open pull requests" else "This node’s pull request", style = MaterialTheme.typography.titleMedium)
        else Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            listOf(false to "Open", true to "Closed").forEach { (value, label) ->
                TabChip(label, closed == value) { if (closed != value) { closed = value; feed = null; error = "" } }
            }
        }
        // The failed read's Retry stays at the top of the list, so recovering
        // never depends on scrolling to find a control.
        if (error.isNotEmpty()) Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(error, color = MeshColors.amberStrong, modifier = Modifier.weight(1f))
            MeshTextButton(enabled = !merging, onClick = { refresh.request() }) { Text("Retry") }
        }
        if (feed == null && error.isEmpty()) Text("Loading pull requests…")
        if (nodeId == null && focusNumber != null) Text("Showing PR #$focusNumber")
        feed?.let { current ->
            if (!current.complete) Text("Showing first ${current.returned}${current.total?.let { " of $it" }.orEmpty()} pull requests. Results are incomplete (${current.reason})." +
                if (nodeId != null) " This node’s PR may be missing from this list." else "", color = MeshColors.amberStrong)
            if (allPrs.isEmpty()) Text(if (nodeId == null) "No ${if (closed) "closed" else "open"} pull requests in the returned results." else if (branch.isEmpty()) "The node has no current branch." else "No open pull request found for $branch in the returned results.")
            else if (prs.isEmpty() && focusNumber != null) Text("PR #$focusNumber is not in the open results.")
        }
        prs.forEach { pr ->
            Card(colors = CardDefaults.cardColors(containerColor = MeshColors.card)) {
                Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("PR #${pr.number}: ${pr.title}", style = MaterialTheme.typography.titleMedium)
                    val open = pr.state == "open"
                    Text(listOf(pr.head, pr.state, if (open) pr.mergeLabel else "").filter { it.isNotEmpty() }.joinToString(" · "), color = MeshColors.secondary)
                    if (open) {
                        Text("Checks: ${when (pr.checks) { "success" -> "passing"; "failure" -> "failing"; null -> "not reported"; else -> pr.checks }}",
                            color = when (pr.checks) { "success" -> MeshColors.greenStrong; "failure", "error" -> MeshColors.redStrong; else -> MeshColors.secondary })
                        Text("Review: ${pr.review?.replace('_', ' ') ?: "no decision reported"}", color = MeshColors.secondary)
                    }
                    if (openNode != null && open) SpawnSplitButton(defaultName, options, "PR #${pr.number}", !state.busy && !merging, { start(pr, null) }, { start(pr, it) })
                    if (pr.url.startsWith("https://")) ExternalLink(pr.url, "Open on GitHub")
                    if (nodeId != null) Button(colors = buildmeshButtonColors(), shape = MaterialTheme.shapes.small, enabled = !state.busy && !merging && pr.canMerge,
                        onClick = { confirming = pr }) { Text(if (merging) "Merging…" else "Squash and merge") }
                }
            }
        }
    }
    sharedBranchSpawn?.let { pending ->
        AlertDialog(onDismissRequest = { if (!state.busy) sharedBranchSpawn = null }, title = { Text("Confirm shared branch") },
            text = { Text("Branch ${pending.pr.head} already has an active agent node. Attach another agent anyway?\n\n${pending.message}") },
            confirmButton = { MeshTextButton(enabled = !state.busy && !merging, onClick = {
                if (start(pending.pr, pending.option, confirmSharedBranch = true)) sharedBranchSpawn = null
            }) { Text("Attach agent") } },
            dismissButton = { MeshTextButton(quiet = true, enabled = !state.busy, onClick = { sharedBranchSpawn = null }) { Text("Cancel") } })
    }
    confirming?.let { pr ->
        AlertDialog(onDismissRequest = { if (!merging) confirming = null }, title = { Text("Confirm squash merge") },
            text = { Text("Squash-merge PR #${pr.number} and delete its branch on GitHub?") },
            confirmButton = { MeshTextButton(enabled = !state.busy && !merging && pr.canMerge, onClick = {
                merging = true
                vm.action { client ->
                    try {
                        client.squashNodePull(meshId, pr)
                        feed = feed?.let { it.copy(items = it.items.filterNot { item -> item.number == pr.number }) }
                        vm.notice("PR #${pr.number} squash-merged. Branch deleted.")
                    } finally { merging = false; confirming = null; refresh.request() }
                }
            }) { Text("Confirm squash merge") } },
            dismissButton = { MeshTextButton(quiet = true, enabled = !merging, onClick = { confirming = null }) { Text("Cancel") } })
    }
}
