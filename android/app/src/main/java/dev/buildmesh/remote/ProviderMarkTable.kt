package dev.buildmesh.remote

import androidx.annotation.DrawableRes

data class ProviderMark(val ids: List<String>, val chip: Long, @param:DrawableRes val drawable: Int)

object ProviderMarkTable {
    val entries: List<ProviderMark> = listOf(
        ProviderMark(listOf("anthropic", "claude", "claude-cloud"), 0xff1d7cfcL, R.drawable.provider_anthropic),
        ProviderMark(listOf("minimax", "mcode"), 0xff6366f1L, R.drawable.provider_minimax),
        ProviderMark(listOf("kimi"), 0xff00c4c4L, R.drawable.provider_kimi),
        ProviderMark(listOf("cursor"), 0xff1b1913L, R.drawable.provider_cursor),
        ProviderMark(listOf("agy"), 0xff10b981L, R.drawable.provider_agy),
        ProviderMark(listOf("opencode"), 0xfff59e0bL, R.drawable.provider_opencode),
        ProviderMark(listOf("opencode2"), 0xfff59e0bL, R.drawable.provider_opencode),
        ProviderMark(listOf("deepseek", "dsh", "deepseek-harness"), 0xff1e88e5L, R.drawable.provider_deepseek),
        ProviderMark(listOf("commandcode", "cmdc", "command-code"), 0xff8c4eddL, R.drawable.provider_commandcode),
        ProviderMark(listOf("terminal"), 0xff9ca3afL, R.drawable.provider_terminal),
        ProviderMark(listOf("codex"), 0xff10a37fL, R.drawable.provider_codex),
        ProviderMark(listOf("openrouter"), 0xff615effL, R.drawable.provider_openrouter),
        ProviderMark(listOf("grok"), 0xff0a0a0aL, R.drawable.provider_grok),
        ProviderMark(listOf("freebuff"), 0xfff97316L, R.drawable.provider_freebuff),
        ProviderMark(listOf("muse-code", "muse"), 0xff0866ffL, R.drawable.provider_muse_code),
        ProviderMark(listOf("cline"), 0xff3ddc84L, R.drawable.provider_cline),
        ProviderMark(listOf("perch"), 0xffc2410cL, R.drawable.provider_perch),
        ProviderMark(listOf("devin"), 0xff2563ebL, R.drawable.provider_devin),
    )
}
