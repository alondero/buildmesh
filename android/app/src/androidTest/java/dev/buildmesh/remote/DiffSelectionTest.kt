package dev.buildmesh.remote

import android.app.Application
import android.content.ClipboardManager
import androidx.activity.ComponentActivity
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.unit.dp
import androidx.test.core.app.ApplicationProvider
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Rule
import org.junit.Test
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue

class DiffSelectionTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

    private fun withDiff(body: String, block: () -> Unit) {
        val app = ApplicationProvider.getApplicationContext<Application>()
        SessionStore(app).clear()
        MockWebServer().use { server ->
            server.start(java.net.InetAddress.getByName("127.0.0.1"), 0)
            server.enqueue(MockResponse().setBody(body))
            val api = BuildmeshApi(server.url("/").toString())
            val vm = BuildmeshViewModel(app)
            try {
                compose.setContent { BuildmeshTheme { DiffScreen(api, 7, "file.txt", vm) } }
                compose.waitUntil(10000) { compose.onAllNodesWithText("+alpha").fetchSemanticsNodes().isNotEmpty() }
                block()
            } finally { api.close(); compose.runOnIdle { vm.forget() } }
        }
    }

    @OptIn(ExperimentalTestApi::class)
    @Test fun copyingSeveralLinesKeepsTheirLineBreaks() {
        withDiff("""{"files":[{"path":"file.txt","hunks":[{"old_start":1,"new_start":1,"lines":[{"line_type":"add","content":"alpha","new_num":1},{"line_type":"add","content":"beta","new_num":2},{"line_type":"add","content":"gamma","new_num":3}]}]}]}""") {
            val first = compose.onNodeWithText("+alpha").fetchSemanticsNode().boundsInRoot
            val last = compose.onNodeWithText("+gamma").fetchSemanticsNode().boundsInRoot
            assertTrue(first.height < compose.density.run { 24.dp.toPx() })
            compose.onRoot().performMouseInput {
                moveTo(first.centerLeft + Offset(1f, 0f)); press()
                moveTo(first.centerLeft + Offset(20f, 0f)); moveTo(last.centerRight - Offset(2f, 0f)); release()
            }
            compose.onRoot().performKeyInput { keyDown(Key.CtrlLeft); pressKey(Key.C); keyUp(Key.CtrlLeft) }
            compose.runOnIdle {
                val copied = compose.activity.getSystemService(ClipboardManager::class.java).primaryClip!!.getItemAt(0).text.toString()
                assertEquals("+alpha\n+beta\n+gamma", copied.trimEnd())
            }
        }
    }
}
