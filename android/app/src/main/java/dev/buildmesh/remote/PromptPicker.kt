package dev.buildmesh.remote

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.*

suspend fun loadSavedPrompts(api: BuildmeshApi): List<JsonObject> {
    val body = api.get("/api/prompts")
    if (body is JsonArray) return body.objects()
    if (body is JsonObject && body.text("error") == "not found") {
        error("Saved prompts require an updated desktop app.")
    }
    error("The desktop sent an unexpected prompts response. Update Buildmesh and refresh.")
}

@Composable
fun SavedPromptsDialog(api: BuildmeshApi, onPick: (String) -> Unit, onClose: () -> Unit) {
    var prompts by remember { mutableStateOf<List<JsonObject>?>(null) }
    var error by remember { mutableStateOf("") }
    var reload by remember { mutableIntStateOf(0) }
    var query by remember { mutableStateOf("") }
    LaunchedEffect(api, reload) {
        prompts = null
        error = ""
        try {
            prompts = loadSavedPrompts(api)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            prompts = emptyList()
            error = friendlyError(e)
        }
    }
    val filtered = prompts.orEmpty().filter {
        val haystack = it.text("name") + "\n" + it.text("body")
        query.isBlank() || haystack.contains(query.trim(), ignoreCase = true)
    }
    AlertDialog(
        onDismissRequest = onClose,
        title = { Text("Saved prompts") },
        text = {
            Column(
                Modifier.fillMaxWidth().heightIn(max = 520.dp).verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                OutlinedTextField(
                    colors = buildmeshTextFieldColors(),
                    value = query,
                    onValueChange = { query = it },
                    label = { Text("Search prompts") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                if (prompts == null) Text("Loading saved prompts…", color = MeshColors.secondary)
                if (error.isNotEmpty()) {
                    Text(error, color = MeshColors.amberStrong)
                    MeshTextButton(onClick = { reload++ }) { Text("Retry") }
                }
                if (prompts != null && prompts!!.isEmpty() && error.isEmpty()) {
                    Text("No saved prompts on the desktop.", color = MeshColors.secondary)
                }
                if (prompts != null && prompts!!.isNotEmpty() && filtered.isEmpty()) {
                    Text("No prompts match.", color = MeshColors.secondary)
                }
                filtered.forEach { prompt ->
                    val name = prompt.text("name")
                    val body = prompt.text("body")
                    OutlinedButton(
                        colors = buildmeshSecondaryButtonColors(),
                        shape = MaterialTheme.shapes.small,
                        onClick = { onPick(body) },
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(Modifier.fillMaxWidth()) {
                            Text(name, fontWeight = FontWeight.Medium, color = MeshColors.text)
                            if (body.isNotEmpty()) {
                                Text(
                                    body.take(160) + if (body.length > 160) "…" else "",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MeshColors.secondary,
                                )
                            }
                        }
                    }
                }
            }
        },
        confirmButton = { MeshTextButton(quiet = true, onClick = onClose) { Text("Cancel") } },
    )
}
