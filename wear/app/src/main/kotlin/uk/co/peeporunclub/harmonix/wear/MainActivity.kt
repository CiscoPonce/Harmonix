package uk.co.peeporunclub.harmonix.wear

import android.content.ActivityNotFoundException
import android.content.Intent
import android.media.AudioAttributes
import android.media.MediaPlayer
import android.net.Uri
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.Image
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.wear.compose.foundation.lazy.AutoCenteringParams
import androidx.wear.compose.foundation.lazy.ScalingLazyColumn
import androidx.wear.compose.foundation.lazy.rememberScalingLazyListState
import androidx.wear.compose.material.Button
import androidx.wear.compose.material.ButtonDefaults
import androidx.wear.compose.material.CompactChip
import androidx.wear.compose.material.MaterialTheme
import androidx.wear.compose.material.PositionIndicator
import androidx.wear.compose.material.Scaffold
import androidx.wear.compose.material.Text
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

class MainActivity : ComponentActivity() {
    private var player: MediaPlayer? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val store = SessionStore(this)
        val api = HarmonixApi(store)
        setContent {
            MaterialTheme {
                WatchApp(api = api, store = store, play = ::playFile, playClip = ::playClip, stop = ::stop)
            }
        }
    }

    override fun onDestroy() {
        stop()
        super.onDestroy()
    }

    private fun stop() {
        player?.release()
        player = null
    }

    private fun playFile(bytes: ByteArray) {
        playClip(bytes, "word.wav", 0)
    }

    private fun playClip(bytes: ByteArray, name: String, seekMs: Int): Boolean {
        stop()
        val file = File(cacheDir, name)
        file.writeBytes(bytes)
        return try {
            player = MediaPlayer().apply {
                setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                        .build()
                )
                setDataSource(file.absolutePath)
                setOnCompletionListener { stop() }
                setOnErrorListener { _, _, _ ->
                    stop()
                    true
                }
                prepare()
                val at = seekMs.coerceIn(0, (duration - 800).coerceAtLeast(0))
                if (at > 0) seekTo(at)
                start()
            }
            true
        } catch (_: Exception) {
            stop()
            false
        }
    }
}

@Composable
private fun WatchApp(
    api: HarmonixApi,
    store: SessionStore,
    play: (ByteArray) -> Unit,
    playClip: (ByteArray, String, Int) -> Boolean,
    stop: () -> Unit,
) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val scope = rememberCoroutineScope()
    var signedIn by remember { mutableStateOf(!store.accessToken.isNullOrBlank()) }
    var card by remember { mutableStateOf(store.cachedCard()) }
    var busy by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf<String?>(null) }
    var isResumed by remember {
        mutableStateOf(lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED))
    }

    fun load(next: Boolean) {
        val showBusy = next || card == null
        if (showBusy) busy = true
        message = null
        scope.launch {
            val result = withContext(Dispatchers.IO) {
                runCatching { api.loadWord(next) }
            }
            if (showBusy) busy = false
            result.onSuccess {
                card = it
                store.saveCard(it)
                message = null
            }.onFailure {
                if (store.accessToken.isNullOrBlank()) signedIn = false
                message = it.message ?: "No word yet"
            }
        }
    }

    fun refreshCurrent() {
        if (!signedIn) return
        val needsInitialLoad = card == null
        if (needsInitialLoad) busy = true
        scope.launch {
            val result = withContext(Dispatchers.IO) {
                runCatching { api.loadCurrent() }
            }
            if (needsInitialLoad) busy = false
            result.onSuccess { incoming ->
                if (!CardSync.sameCard(card, incoming)) {
                    card = incoming
                    store.saveCard(incoming)
                }
                message = null
            }.onFailure {
                if (store.accessToken.isNullOrBlank()) {
                    card = null
                    signedIn = false
                } else if (card == null) {
                    message = it.message ?: "No word yet"
                }
            }
        }
    }

    if (!signedIn) {
        SignInScreen(
            busy = busy,
            message = message,
            onSubmit = { email, password ->
                busy = true
                message = null
                scope.launch {
                    val result = withContext(Dispatchers.IO) {
                        runCatching { api.login(email, password) }
                    }
                    busy = false
                    result.onSuccess { signedIn = true }
                        .onFailure { message = "Check email and password" }
                }
            },
        )
    } else {
        Box(
            modifier = Modifier.fillMaxSize().padding(start = 20.dp, end = 20.dp, top = 32.dp),
            contentAlignment = Alignment.Center,
        ) {
            WordCardView(
                        card = card,
                        busy = busy,
                        message = message,
                        onWord = {
                            val word = card?.word ?: return@WordCardView
                            stop()
                            busy = true
                            scope.launch {
                                val bytes = withContext(Dispatchers.IO) {
                                    runCatching { api.pronounce(word) }
                                }
                                busy = false
                                bytes.onSuccess { play(it) }
                                    .onFailure { message = "Could not speak the word" }
                            }
                        },
                        onSpotify = {
                            val current = card ?: return@WordCardView
                            val query = listOf(current.song, current.artist)
                                .filter { it.isNotBlank() }
                                .joinToString(" ")
                            if (query.isBlank()) return@WordCardView
                            val spotify = Intent(
                                Intent.ACTION_VIEW,
                                Uri.parse("spotify:search:${Uri.encode(query)}"),
                            ).apply { setPackage("com.spotify.music") }
                            try {
                                context.startActivity(spotify)
                            } catch (_: ActivityNotFoundException) {
                                message = "Spotify is not on this watch"
                            }
                        },
                        onNext = { load(card != null) },
                        onSignOut = {
                            stop()
                            store.clear()
                            card = null
                            signedIn = false
                        },
                    )
        }
    }

    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_RESUME -> isResumed = true
                Lifecycle.Event.ON_PAUSE -> isResumed = false
                else -> Unit
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    LaunchedEffect(signedIn, isResumed) {
        if (!signedIn || !isResumed) return@LaunchedEffect
        refreshCurrent()
        while (isActive) {
            delay(CardSync.REFRESH_INTERVAL_MS)
            refreshCurrent()
        }
    }
}

@Composable
private fun SignInScreen(
    busy: Boolean,
    message: String?,
    onSubmit: (String, String) -> Unit,
) {
    val listState = rememberScalingLazyListState()
    Scaffold(positionIndicator = { PositionIndicator(scalingLazyListState = listState) }) {
        ScalingLazyColumn(
            state = listState,
            modifier = Modifier.fillMaxSize(),
            horizontalAlignment = Alignment.CenterHorizontally,
            autoCentering = AutoCenteringParams(itemIndex = 0),
            contentPadding = PaddingValues(horizontal = 22.dp, vertical = 28.dp),
        ) {
            item { SignIn(busy = busy, message = message, onSubmit = onSubmit) }
        }
    }
}

@Composable
private fun SignIn(busy: Boolean, message: String?, onSubmit: (String, String) -> Unit) {
    var email by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    val fieldColors = TextFieldDefaults.colors(
        focusedTextColor = Color.White,
        unfocusedTextColor = Color.White,
        focusedContainerColor = Color(0xFF1A1A1A),
        unfocusedContainerColor = Color(0xFF1A1A1A),
    )
    Column(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 8.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        HarmonixMark()
        OutlinedTextField(
            value = email,
            onValueChange = { email = it },
            label = { androidx.compose.material3.Text("Email") },
            singleLine = true,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email),
            colors = fieldColors,
            modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
            value = password,
            onValueChange = { password = it },
            label = { androidx.compose.material3.Text("Password") },
            singleLine = true,
            visualTransformation = PasswordVisualTransformation(),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
            colors = fieldColors,
            modifier = Modifier.fillMaxWidth(),
        )
        Button(
            onClick = { onSubmit(email, password) },
            enabled = !busy && email.isNotBlank() && password.isNotBlank(),
            modifier = Modifier.fillMaxWidth(),
            colors = ButtonDefaults.primaryButtonColors(backgroundColor = Color.White, contentColor = Color.Black),
        ) {
            Text(if (busy) "…" else "Sign in")
        }
        if (message != null) {
            Text(message, textAlign = TextAlign.Center, modifier = Modifier.fillMaxWidth())
        }
    }
}

@Composable
private fun WordCardView(
    card: WordCard?,
    busy: Boolean,
    message: String?,
    onWord: () -> Unit,
    onSpotify: () -> Unit,
    onNext: () -> Unit,
    onSignOut: () -> Unit,
) {
    Column(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 10.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        FittingWord(card?.word?.uppercase()?.ifBlank { null } ?: "…")
        val current = card
        if (current != null && current.translation.isNotBlank()) {
            Text(current.translation, textAlign = TextAlign.Center, fontSize = 13.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
        if (current != null && current.song.isNotBlank()) {
            Text(
                listOf(current.song, current.artist).filter { it.isNotBlank() }.joinToString(" · "),
                textAlign = TextAlign.Center,
                fontSize = 11.sp,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Button(
                onClick = onWord,
                enabled = card != null && !busy,
                colors = ButtonDefaults.primaryButtonColors(backgroundColor = Color.White, contentColor = Color.Black),
            ) { Text("Word") }
            Button(
                onClick = onSpotify,
                enabled = card != null && (card.song.isNotBlank() || card.artist.isNotBlank()),
                colors = ButtonDefaults.secondaryButtonColors(),
            ) { Text("Spotify") }
        }
        CompactChip(
            onClick = onNext,
            enabled = !busy,
            label = { Text(if (busy) "…" else if (card == null) "Try again" else "Next") },
        )
        if (message != null) Text(message, textAlign = TextAlign.Center, fontSize = 11.sp)
        Text(
            "Sign out",
            fontSize = 11.sp,
            modifier = Modifier.clickable(onClick = onSignOut),
        )
    }
}

private fun wordTextSize(text: String) = when {
    text.length >= 14 -> 16.sp
    text.length >= 11 -> 18.sp
    text.length >= 9 -> 20.sp
    text.length >= 8 -> 24.sp
    else -> 28.sp
}

@Composable
private fun FittingWord(text: String) {
    var size by remember(text) { mutableStateOf(wordTextSize(text)) }
    Text(
        text = text,
        modifier = Modifier.fillMaxWidth(),
        fontSize = size,
        fontWeight = FontWeight.Black,
        textAlign = TextAlign.Center,
        maxLines = 1,
        softWrap = false,
        overflow = TextOverflow.Clip,
        onTextLayout = { result ->
            if (result.didOverflowWidth && size.value > 16f) {
                size = (size.value * 0.88f).sp
            }
        },
    )
}

@Composable
private fun HarmonixMark() {
    Image(
        painter = painterResource(R.drawable.logo_mark),
        contentDescription = "Harmonix",
        modifier = Modifier.size(44.dp),
    )
}
