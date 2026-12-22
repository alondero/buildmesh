package dev.buildmesh.remote

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.LinkInteractionListener
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp

private const val PATH_SCHEME = "buildmesh-path:"

private fun linkStyles() = TextLinkStyles(style = SpanStyle(color = MeshColors.accentStrong, textDecoration = TextDecoration.Underline))
private fun codeStyle() = SpanStyle(fontFamily = FontFamily.Monospace, background = MeshColors.cardHover, color = MeshColors.text)
private fun pathStyle() = SpanStyle(fontFamily = FontFamily.Monospace, color = MeshColors.accentStrong)

@Composable
fun ChatMessageText(
    text: String,
    basePath: String?,
    githubUrl: String?,
    onOpenPath: (String) -> Unit,
    modifier: Modifier = Modifier,
    maxBlocks: Int = Int.MAX_VALUE,
) {
    val blocks = remember(text, basePath) { parseChatBlocks(text, basePath) }
    val uriHandler = LocalUriHandler.current
    val listener = remember(onOpenPath, uriHandler) {
        object : LinkInteractionListener {
            override fun onClick(link: LinkAnnotation) {
                val url = (link as? LinkAnnotation.Url)?.url ?: return
                if (url.startsWith(PATH_SCHEME)) onOpenPath(url.removePrefix(PATH_SCHEME))
                else runCatching { uriHandler.openUri(url) }
            }
        }
    }
    Column(modifier) {
        blocks.take(maxBlocks).forEach { block -> ChatBlockView(block, githubUrl, listener) }
    }
}

@Composable
private fun ChatBlockView(block: ChatBlock, githubUrl: String?, listener: LinkInteractionListener) {
    when (block) {
        is ChatBlock.Paragraph -> Text(inlineText(block.inlines, githubUrl, listener), style = MaterialTheme.typography.bodyMedium, color = MeshColors.text)
        is ChatBlock.Heading -> Text(
            inlineText(block.inlines, githubUrl, listener),
            style = when (block.level) {
                1 -> MaterialTheme.typography.titleLarge
                2 -> MaterialTheme.typography.titleMedium
                else -> MaterialTheme.typography.titleSmall
            },
            fontWeight = FontWeight.SemiBold,
            color = MeshColors.text,
        )
        is ChatBlock.BulletItem -> MarkerRow("•", block.inlines, githubUrl, listener)
        is ChatBlock.OrderedItem -> MarkerRow("${block.number}.", block.inlines, githubUrl, listener)
        is ChatBlock.BlockQuote -> Surface(color = MeshColors.card, shape = MaterialTheme.shapes.small, modifier = Modifier.padding(vertical = 2.dp)) {
            Column(Modifier.padding(horizontal = 10.dp, vertical = 6.dp)) {
                block.blocks.forEach { inner -> ChatBlockView(inner, githubUrl, listener) }
            }
        }
        is ChatBlock.CodeBlock -> Surface(
            color = MeshColors.input,
            shape = MaterialTheme.shapes.small,
            border = BorderStroke(1.dp, MeshColors.borderDefault),
            modifier = Modifier.padding(vertical = 2.dp),
        ) {
            Text(block.code, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace, color = MeshColors.text, modifier = Modifier.padding(8.dp))
        }
        ChatBlock.Rule -> HorizontalDivider(color = MeshColors.borderSubtle, modifier = Modifier.padding(vertical = 4.dp))
    }
}

@Composable
private fun MarkerRow(marker: String, inlines: List<ChatInline>, githubUrl: String?, listener: LinkInteractionListener) {
    Row {
        Text(marker, style = MaterialTheme.typography.bodyMedium, color = MeshColors.secondary, modifier = Modifier.padding(end = 6.dp))
        Text(inlineText(inlines, githubUrl, listener), style = MaterialTheme.typography.bodyMedium, color = MeshColors.text)
    }
}

private fun inlineText(inlines: List<ChatInline>, githubUrl: String?, listener: LinkInteractionListener): AnnotatedString =
    buildAnnotatedString { inlines.forEach { appendInline(it, githubUrl, listener) } }

private fun plainOf(inline: ChatInline): String = when (inline) {
    is ChatInline.Text -> inline.text
    is ChatInline.Code -> inline.code
    is ChatInline.Strong -> inline.children.joinToString("") { plainOf(it) }
    is ChatInline.Emphasis -> inline.children.joinToString("") { plainOf(it) }
    is ChatInline.Link -> inline.children.joinToString("") { plainOf(it) }
    is ChatInline.IssueRef -> inline.text
}

private fun AnnotatedString.Builder.appendInline(inline: ChatInline, githubUrl: String?, listener: LinkInteractionListener) {
    when (inline) {
        is ChatInline.Text -> append(inline.text)
        is ChatInline.Code -> {
            val path = inline.resolvedPath
            if (path == null) withStyle(codeStyle()) { append(inline.code) }
            else withLink(LinkAnnotation.Url(url = PATH_SCHEME + path, styles = linkStyles(), linkInteractionListener = listener)) {
                withStyle(pathStyle()) { append(inline.code) }
            }
        }
        is ChatInline.Strong -> withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) {
            inline.children.forEach { appendInline(it, githubUrl, listener) }
        }
        is ChatInline.Emphasis -> withStyle(SpanStyle(fontStyle = FontStyle.Italic)) {
            inline.children.forEach { appendInline(it, githubUrl, listener) }
        }
        is ChatInline.Link -> {
            val path = if (inline.web) null else inline.resolvedPath
            if (path == null && !inline.web) append(plainOf(inline))
            else withLink(LinkAnnotation.Url(url = if (path != null) PATH_SCHEME + path else inline.href, styles = linkStyles(), linkInteractionListener = listener)) {
                append(plainOf(inline))
            }
        }
        is ChatInline.IssueRef -> {
            if (githubUrl.isNullOrEmpty()) append(inline.text)
            else withLink(LinkAnnotation.Url(url = "$githubUrl/issues/${inline.number}", styles = linkStyles(), linkInteractionListener = listener)) {
                append(inline.text)
            }
        }
    }
}
