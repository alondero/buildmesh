package dev.buildmesh.remote

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.DisableSelection
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.awaitCancellation
import kotlinx.serialization.json.*
import okhttp3.Headers
import okhttp3.HttpUrl.Companion.toHttpUrl

// `decode` runs inside the guard so a response shape this build does not
// understand becomes an error notice instead of a throw during composition.
//
// `onRead` fires when a read lands, so a pull that asked for it can retire
// its own indicator — including when the answer is identical to the last one.
@Composable
internal fun <T> rememberRemote(api: BuildmeshApi, path: String, vm: BuildmeshViewModel, reload: Int = 0, onRead: (() -> Unit)? = null, decode: (JsonElement) -> T): State<RemoteLoad<T>> {
    val state by vm.state.collectAsState()
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    return produceState(RemoteLoad(), api, path, reload, state.resourceRevision, lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            value = RemoteLoad()
            try { value = RemoteLoad(loading = false, data = decode(api.get(path))) }
            catch (e: CancellationException) { throw e }
            catch (e: Exception) { value = RemoteLoad(loading = false, error = friendlyError(e)); vm.report(e) }
            onRead?.invoke()
            awaitCancellation()
        }
    }
}

@Composable
internal fun <T> rememberRemoteWithHeaders(api: BuildmeshApi, path: String, vm: BuildmeshViewModel, reload: Int = 0, onRead: (() -> Unit)? = null, decode: (JsonElement, Headers) -> T): State<RemoteLoad<T>> {
    val state by vm.state.collectAsState()
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    return produceState(RemoteLoad(), api, path, reload, state.resourceRevision, lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            value = RemoteLoad()
            try {
                val response = api.getWithHeaders(path)
                value = RemoteLoad(loading = false, data = decode(response.body, response.headers))
            }
            catch (e: CancellationException) { throw e }
            catch (e: Exception) { value = RemoteLoad(loading = false, error = friendlyError(e)); vm.report(e) }
            onRead?.invoke()
            awaitCancellation()
        }
    }
}

internal data class RemoteLoad<T>(val loading: Boolean = true, val data: T? = null, val error: String = "")

@Composable
internal fun LoadNotice(load: RemoteLoad<*>, retry: () -> Unit) {
    if (load.loading) CenterNote(message = "Loading…")
    else if (load.error.isNotEmpty()) Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
        CenterNote(message = load.error)
        MeshTextButton(onClick = retry) { Text("Retry") }
    }
}

fun archiveDetail(session: JsonObject, now: Long): String {
    val timestamp = session.text("timestamp")
    val age = parseTimestamp(timestamp)?.let { "${formatElapsed(now - it).substringBefore(' ')} ago" } ?: timestamp
    return listOf(session.text("branch"), age).filter { it.isNotBlank() }.joinToString(" · ")
}

@Composable
fun ResourceScreen(api: BuildmeshApi, meshId: Long, screen: String, state: RemoteState, vm: BuildmeshViewModel, openNode: (Long) -> Unit, initialIssue: Long = 0L) {
    if (screen == "issues") {
        IssuesResourceScreen(api, meshId, state, vm, openNode, initialIssue)
        return
    }
    ArchiveResourceScreen(api, meshId, state, vm, openNode)
}

/**
 * The mesh's archived sessions.
 *
 * The list refreshes by pulling down, and the app-bar action stays the
 * shared recovery affordance; a failed read keeps its own Retry, above the
 * fold, so the screen never needs a scroll to recover.
 */
@Composable
private fun ArchiveResourceScreen(api: BuildmeshApi, meshId: Long, state: RemoteState, vm: BuildmeshViewModel, openNode: (Long) -> Unit) {
    val refresh = remember { ListingRefresh() }
    val load by rememberRemote(api, "/api/meshes/$meshId/agent-nodes/discover", vm, refresh.reload, onRead = { refresh.settle() }) { it.objects() }
    val resources = load.data
    var selected by remember(state.draftNamespace, meshId) { mutableStateOf<JsonObject?>(null) }
    var provider by rememberSaveable(state.draftNamespace, meshId) { mutableStateOf("") }
    val options = state.providers.filter {
        it.text("unavailable_reason").isEmpty() && launchableWithoutConfiguration(it) && it.flag("resumable")
    }
    LaunchedEffect(options) { if (options.none { it.text("id") == provider }) provider = options.firstOrNull()?.text("id").orEmpty() }
    PullToRefreshList(refresh, Modifier.fillMaxSize()) {
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            item { LoadNotice(load) { refresh.request() } }
            if (resources != null && resources.isEmpty()) item { CenterNote("No discoverable nodes", "This mesh has no archived nodes.") }
            items(resources.orEmpty()) { item ->
                Card(colors = CardDefaults.cardColors(containerColor = MeshColors.card)) {
                    Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(item.text("first_message").ifEmpty { "Archived session" }, style = MaterialTheme.typography.titleMedium)
                        Text(archiveDetail(item, System.currentTimeMillis()), color = MeshColors.secondary)
                        Button(colors = buildmeshTonalButtonColors(), shape = MaterialTheme.shapes.small, enabled = !state.busy && options.isNotEmpty(), onClick = { selected = item }) { Text("Import and resume") }
                    }
                }
            }
        }
    }
    selected?.let { item ->
        AlertDialog(onDismissRequest = { if (!state.busy) selected = null }, title = { Text("Resume with") },
            text = { Selector("Resume with", options.map { it.text("id") to it.text("label") }, provider, { provider = it }, enabled = !state.busy) },
            confirmButton = { MeshTextButton(enabled = !state.busy && provider.isNotEmpty(), onClick = {
                vm.action { client ->
                    val node = try { client.post("/api/meshes/$meshId/agent-nodes/import-and-resume", buildJsonObject {
                        put("cli_session_id", item.text("session_id")); put("branch", item.text("branch").ifEmpty { "main" }); put("provider", provider)
                        item.text("worktree_name").takeIf { it.isNotEmpty() }?.let { put("worktree_name", it) }
                    }) } catch (e: ApiException) {
                        if (e.status == 207) selected = null
                        throw e
                    }
                    vm.acceptNode(node.obj())
                    selected = null; openNode(node.obj().number("id"))
                }
            }) { Text(if (state.busy) "Starting…" else "Start") } },
            dismissButton = { MeshTextButton(quiet = true, enabled = !state.busy, onClick = { selected = null }) { Text("Cancel") } })
    }
}

@Composable
fun ChangesScreen(api: BuildmeshApi, id: Long, vm: BuildmeshViewModel, openFile: (String) -> Unit) {
    val refresh = remember { ListingRefresh() }
    val changesLoad by rememberRemoteWithHeaders(
        api,
        "/api/agents/$id/git/status",
        vm,
        refresh.reload,
        onRead = { refresh.settle() },
        decode = ::parseChangesWindow,
    )
    val branchLoad by rememberRemote(api, "/api/agents/$id/git/branch", vm, refresh.reload, onRead = { refresh.settle() }) { it.obj().text("branch") }
    val state by vm.state.collectAsState()
    val changeWindow = changesLoad.data
    val changes = changeWindow?.files.orEmpty()
    val review = changeWindow?.let { it.review ?: deriveReview(it.files) }
    var expandedGroups by remember(id) { mutableStateOf(setOf("source", "tests")) }
    var splitSent by remember(id) { mutableStateOf(false) }
    PullToRefreshList(refresh, Modifier.fillMaxSize(), reads = 2) {
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            item { Text("Branch: ${branchLoad.data.orEmpty()}", color = MeshColors.secondary) }
            item { LoadNotice(changesLoad) { refresh.request() }; LoadNotice(branchLoad) { refresh.request() } }
            if (changeWindow != null && changes.isEmpty()) item { CenterNote("No changes", "The working tree is clean.") }
            if (changeWindow != null && changeWindow.truncated) {
                item {
                    Text(
                        "Showing the first ${changes.size} of ${changeWindow.total} changed files.",
                        color = MeshColors.amberStrong,
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
            }
            if (changeWindow != null && changes.isNotEmpty() && review != null) {
                item {
                    Card(colors = CardDefaults.cardColors(containerColor = MeshColors.card)) {
                        Column(Modifier.fillMaxWidth().padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            val linesSuffix = if (changeWindow.truncated) "" else buildString {
                                if (review.readingAdditions > 0) append("  +${review.readingAdditions}")
                                if (review.readingDeletions > 0) append("  −${review.readingDeletions}")
                            }
                            Text(
                                "Needs reading: ${review.readingFiles} ${if (review.readingFiles == 1) "file" else "files"}$linesSuffix",
                                style = MaterialTheme.typography.bodyMedium,
                                color = MeshColors.text,
                            )
                            val mechanicalSuffix = if (changeWindow.truncated) "" else buildString {
                                if (review.mechanicalAdditions > 0) append("  +${review.mechanicalAdditions}")
                                if (review.mechanicalDeletions > 0) append("  −${review.mechanicalDeletions}")
                            }
                            Text(
                                "Mechanical: ${review.mechanicalFiles} ${if (review.mechanicalFiles == 1) "file" else "files"}$mechanicalSuffix",
                                style = MaterialTheme.typography.bodyMedium,
                                color = MeshColors.secondary,
                            )
                        }
                    }
                }
            }
            if (changeWindow != null && changes.isNotEmpty() && review?.suggestSplit == true) {
                item {
                    Card(colors = CardDefaults.cardColors(containerColor = MeshColors.amber.copy(alpha = 0.12f))) {
                        Column(Modifier.fillMaxWidth().padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            Text(
                                "Large change set — ${review.readingFiles} ${if (review.readingFiles == 1) "file" else "files"} and ${review.readingLines} ${if (review.readingLines == 1) "line" else "lines"} need reading. Ask the agent to split it?",
                                style = MaterialTheme.typography.bodyMedium,
                                color = MeshColors.text,
                            )
                            Button(
                                colors = buildmeshButtonColors(),
                                shape = MaterialTheme.shapes.small,
                                enabled = !state.busy && !splitSent,
                                onClick = {
                                    vm.action { client ->
                                        client.sendKeys(id, "${review.splitPrompt}\r")
                                        splitSent = true
                                        vm.notice("Asked agent to split")
                                    }
                                },
                            ) { Text(if (splitSent) "Asked agent to split" else "Ask agent to split") }
                        }
                    }
                }
            }
            if (changeWindow != null && changes.isNotEmpty()) {
                val sections = groupReviewFiles(changes)
                sections.forEach { section ->
                    val expanded = section.group in expandedGroups
                    val count = section.files.size
                    item(key = "group-${section.group}") {
                        Card(
                            onClick = {
                                expandedGroups = if (expanded) expandedGroups - section.group else expandedGroups + section.group
                            },
                            colors = CardDefaults.cardColors(containerColor = MeshColors.cardHover),
                        ) {
                            Row(
                                Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Icon(if (expanded) Icons.Default.ExpandMore else Icons.AutoMirrored.Filled.KeyboardArrowRight, null, tint = MeshColors.muted)
                                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                    Text(
                                        "${section.label} · $count ${if (count == 1) "file" else "files"}",
                                        style = MaterialTheme.typography.titleSmall,
                                        color = MeshColors.text,
                                    )
                                    Text(section.reason, style = MaterialTheme.typography.bodySmall, color = MeshColors.secondary)
                                }
                                Text(if (expanded) "Hide" else "Show", style = MaterialTheme.typography.labelLarge, color = MeshColors.accentStrong)
                            }
                        }
                    }
                    if (expanded) {
                        items(section.files, key = { changedFileKey(it) }) { entry ->
                            Card(onClick = { openFile(entry.path) }, colors = CardDefaults.cardColors(containerColor = MeshColors.card)) {
                                Column(Modifier.fillMaxWidth().padding(16.dp)) {
                                    Text(entry.path.substringAfterLast('/'), fontFamily = FontFamily.Monospace)
                                    val directory = entry.path.substringBeforeLast('/', "")
                                    if (directory.isNotEmpty()) Text(directory, style = MaterialTheme.typography.bodySmall,
                                        fontFamily = FontFamily.Monospace, color = MeshColors.secondary)
                                    Text(changeDetail(entry), color = MeshColors.secondary)
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
fun DiffScreen(api: BuildmeshApi, id: Long, file: String, vm: BuildmeshViewModel) {
    val url = (api.origin + "/api/agents/$id/diff").toHttpUrl().newBuilder().addQueryParameter("path", file).build()
    var reload by remember { mutableIntStateOf(0) }
    val load by rememberRemote(api, url.encodedPath + "?" + url.encodedQuery, vm, reload, decode = ::parseDiffView)
    val hunks = load.data?.hunks
    val word = load.data?.word
    val digits = hunks.orEmpty().flatMap { it.second }.maxOfOrNull { lineNumber(it) }?.toString()?.length ?: 1
    val gutter = with(LocalDensity.current) { (digits * 8 + 8).sp.toDp() }
    val blocks = remember(hunks) { hunks?.map { (hunk, lines) -> hunk to lines.chunked(DiffBlockLines) } }
    Box(Modifier.fillMaxSize()) {
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(vertical = 12.dp)) {
            item { SelectionContainer { Text(file, fontFamily = FontFamily.Monospace, modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp)) } }
            if (word != null) item { Text(word, color = MeshColors.secondary, modifier = Modifier.padding(horizontal = 12.dp)) }
            item { LoadNotice(load) { reload++ } }
            blocks?.forEach { (hunk, parts) ->
                item {
                    Text("@@ −${hunk.number("old_start")} +${hunk.number("new_start")} @@", color = MeshColors.accentStrong, fontFamily = FontFamily.Monospace,
                        style = MaterialTheme.typography.bodySmall, modifier = Modifier.fillMaxWidth().background(MeshColors.surface).padding(horizontal = 12.dp, vertical = 6.dp))
                }
                items(parts) { lines -> SelectionContainer { Column { lines.forEach { line -> DiffLine(line, gutter) } } } }
            }
            if (hunks != null && hunks.isEmpty()) item {
                CenterNote(message = if (word == "binary") "Binary file changed — no text diff to show." else "No diff is available for this file.")
            }
        }
    }
}

private const val DiffBlockLines = 100

internal fun lineNumber(line: JsonObject): Long = line.number(if (line.text("line_type") == "remove") "old_num" else "new_num")

@Composable
private fun DiffLine(line: JsonObject, gutter: Dp) {
    val kind = line.text("line_type")
    val prefix = when (kind) { "add" -> "+"; "remove" -> "−"; else -> " " }
    val tint = when (kind) { "add" -> MeshColors.green.copy(alpha = 0.15f); "remove" -> MeshColors.red.copy(alpha = 0.15f); else -> Color.Transparent }
    val style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace)
    Row(Modifier.fillMaxWidth().background(tint).padding(end = 12.dp, top = 1.dp, bottom = 1.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        DisableSelection {
            Text(lineNumber(line).takeIf { it > 0 }?.toString().orEmpty(), style = style, color = MeshColors.muted, textAlign = TextAlign.End,
                maxLines = 1, softWrap = false, modifier = Modifier.width(gutter).clearAndSetSemantics {})
        }
        Text(prefix + line.text("content"), style = style, modifier = Modifier.weight(1f),
            color = when (kind) { "add" -> MeshColors.greenStrong; "remove" -> MeshColors.redStrong; else -> MeshColors.text })
        Text("\n", fontSize = 1.sp, lineHeight = 1.sp, modifier = Modifier.align(Alignment.Bottom).requiredHeight(1.dp).clearAndSetSemantics {})
    }
}

@Composable
fun CreatePrScreen(api: BuildmeshApi, meshId: Long, nodeId: Long, vm: BuildmeshViewModel) {
    val state by vm.state.collectAsState()
    var reload by remember { mutableIntStateOf(0) }
    val sourceLoad by rememberRemote(api, "/api/meshes/$meshId/pr/source?node_id=$nodeId", vm, reload, decode = ::prSource)
    val source = sourceLoad.data
    var title by rememberSaveable(state.draftNamespace, nodeId) { mutableStateOf(vm.draft("pr-title-$nodeId")) }
    var body by rememberSaveable(state.draftNamespace, nodeId) { mutableStateOf(vm.draft("pr-body-$nodeId")) }
    var base by rememberSaveable(state.draftNamespace, nodeId) { mutableStateOf("") }
    var result by rememberSaveable(state.draftNamespace, nodeId) { mutableStateOf("") }
    LaunchedEffect(source) { if (base.isEmpty()) source?.let { base = it.base } }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).imePadding().padding(20.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
        LoadNotice(sourceLoad) { reload++ }
        source?.let { Text("${it.head} → ${base.ifBlank { it.base }}", fontFamily = FontFamily.Monospace, color = MeshColors.secondary) }
        OutlinedTextField(colors = buildmeshTextFieldColors(), enabled = !state.busy, value = title, onValueChange = { title = it; vm.saveDraft("pr-title-$nodeId", it) }, label = { Text("Title") }, modifier = Modifier.fillMaxWidth())
        OutlinedTextField(colors = buildmeshTextFieldColors(), enabled = !state.busy, value = body, onValueChange = { body = it; vm.saveDraft("pr-body-$nodeId", it) }, label = { Text("Description") }, minLines = 4, modifier = Modifier.fillMaxWidth())
        OutlinedTextField(colors = buildmeshTextFieldColors(), enabled = !state.busy && source != null, value = base, onValueChange = { base = it }, label = { Text("Base branch") }, modifier = Modifier.fillMaxWidth())
        Button(colors = buildmeshButtonColors(), shape = MaterialTheme.shapes.small, enabled = !state.busy && source != null && title.isNotBlank() && result.isEmpty(), onClick = {
            val previewed = source ?: return@Button
            vm.action { client ->
                val auth = client.get("/api/gh/auth").obj()
                check(auth.flag("ok")) { "Sign in to GitHub with gh on the desktop first." }
                result = client.post("/api/meshes/$meshId/pr", pullRequestBody(nodeId, title, body, previewed, base)).obj().text("url")
                vm.saveDraft("pr-title-$nodeId", ""); vm.saveDraft("pr-body-$nodeId", "")
                vm.notice("Pull request created")
            }
        }, modifier = Modifier.fillMaxWidth()) { Text("Create pull request") }
        if (result.isNotEmpty()) ExternalLink(result, "Open pull request")
    }
}

@Composable
internal fun ExternalLink(url: String, label: String) {
    val handler = LocalUriHandler.current
    MeshTextButton(onClick = { if (url.startsWith("https://")) handler.openUri(url) }) { Text(label) }
}
