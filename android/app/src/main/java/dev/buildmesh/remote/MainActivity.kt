package dev.buildmesh.remote

import android.content.Intent
import android.content.res.Configuration
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf

fun sharedPrompt(subject: String?, text: String?): String {
    val body = text.orEmpty().trim()
    val title = subject.orEmpty().trim()
    return if (title.isEmpty() || title in body) body else "$title\n$body".trim()
}

fun appendToDraft(draft: String, text: String): String =
    if (draft.isBlank()) text else draft.trimEnd() + "\n\n" + text

internal fun sharedPromptOf(intent: Intent?, restored: Boolean): String {
    if (intent?.action != Intent.ACTION_SEND || restored) return ""
    if (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return ""
    return sharedPrompt(intent.getStringExtra(Intent.EXTRA_SUBJECT), intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString())
}

class MainActivity : ComponentActivity() {
    private val vm by viewModels<BuildmeshViewModel>()
    private val invitation = mutableStateOf("")
    private val requestedNode = mutableLongStateOf(0L)
    private val sharedText = mutableStateOf("")

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val light = isLightTheme(
            DisplayPreferencesStore(this).read().theme,
            (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES,
        )
        enableEdgeToEdge(
            statusBarStyle = meshSystemBarStyle(light),
            navigationBarStyle = meshSystemBarStyle(light),
        )
        receiveInvitation(intent, restored = savedInstanceState != null)
        setContent {
            BuildmeshTheme {
                BuildmeshApp(vm, invitation.value, requestedNode.longValue, { requestedNode.longValue = 0L },
                    sharedText = sharedText.value, onSharedTextConsumed = { sharedText.value = "" })
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        receiveInvitation(intent)
    }

    private fun receiveInvitation(intent: Intent?, restored: Boolean = false) {
        if (intent?.action == Intent.ACTION_SEND) {
            sharedText.value = sharedPromptOf(intent, restored)
            intent.action = Intent.ACTION_MAIN
            return
        }
        val uri = intent?.data ?: return
        if (uri.scheme == "buildmesh" && uri.host == "pair") invitation.value = uri.getQueryParameter("url").orEmpty()
        // A notification names the node it is about, so tapping it opens that
        // node rather than the dashboard the phone was left on.
        val nodeId = nodeIdFromLink(uri.toString())
        if (nodeId > 0L) requestedNode.longValue = nodeId
        // Tickets never survive in the Activity intent after delivery.
        intent.data = null
    }
    override fun onResume() { super.onResume(); vm.resume() }
    override fun onPause() { vm.pause(); super.onPause() }
}
