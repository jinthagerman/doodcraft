package doodcraft;

import com.google.gson.Gson;
import com.google.gson.JsonObject;
import com.google.inject.Inject;
import com.velocitypowered.api.event.EventTask;
import com.velocitypowered.api.event.ResultedEvent.ComponentResult;
import com.velocitypowered.api.event.Subscribe;
import com.velocitypowered.api.event.connection.DisconnectEvent;
import com.velocitypowered.api.event.connection.LoginEvent;
import com.velocitypowered.api.event.player.PlayerChooseInitialServerEvent;
import com.velocitypowered.api.event.player.ServerPreConnectEvent;
import com.velocitypowered.api.proxy.Player;
import com.velocitypowered.api.proxy.ProxyServer;
import com.velocitypowered.api.proxy.server.PingOptions;
import com.velocitypowered.api.proxy.server.RegisteredServer;
import com.velocitypowered.api.proxy.server.ServerInfo;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse.BodyHandlers;
import java.time.Duration;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import net.kyori.adventure.text.Component;
import org.slf4j.Logger;

/**
 * Asks doodcraft about every player once Microsoft has confirmed who they are. Doodcraft checks the world's guest list
 * and wakes it; this holds the player at "Logging in" until the world answers. Anything going wrong refuses the player.
 */
public final class DoodcraftPlugin {
  /** Minecraft gives up on a login after 30 seconds. */
  private static final Duration PATIENCE = Duration.ofSeconds(25);
  private static final PingOptions PING = PingOptions.builder().timeout(Duration.ofSeconds(1)).build();

  private final ProxyServer proxy;
  private final Logger logger;
  private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();
  private final URI joinUrl = URI.create(setting("DOODCRAFT_URL") + "/api/proxy/join");
  private final String token = setting("PROXY_TOKEN");
  /** The one world each player was let into. */
  private final Map<Player, RegisteredServer> admitted = new ConcurrentHashMap<>();

  private static final class Refused extends Exception {
    Refused(String message) {
      super(message);
    }
  }

  @Inject
  public DoodcraftPlugin(ProxyServer proxy, Logger logger) {
    this.proxy = proxy;
    this.logger = logger;
  }

  private static String setting(String name) {
    String value = System.getenv(name);
    if (value == null || value.isBlank()) throw new IllegalStateException(name + " is not set");
    return value;
  }

  /** Last, so that a ban by another plugin is known before anything is woken. */
  @Subscribe(priority = Short.MIN_VALUE)
  public EventTask onLogin(LoginEvent event) {
    return EventTask.async(() -> {
      if (!event.getResult().isAllowed()) return;
      Player player = event.getPlayer();
      try {
        admitted.put(player, admit(player));
        if (!player.isActive()) admitted.remove(player);
      } catch (Refused e) {
        logger.info("{} was not let in: {}", player.getUsername(), e.getMessage());
        event.setResult(ComponentResult.denied(Component.text(e.getMessage())));
      } catch (Exception e) {
        logger.error("Could not check {}", player.getUsername(), e);
        event.setResult(ComponentResult.denied(Component.text("Can't check the guest list right now. Try again later.")));
      }
    });
  }

  private RegisteredServer admit(Player player) throws Refused, IOException, InterruptedException {
    long deadline = System.nanoTime() + PATIENCE.toNanos();
    JsonObject question = new JsonObject();
    question.addProperty("host", player.getVirtualHost().map(InetSocketAddress::getHostString).orElse(""));
    question.addProperty("uuid", player.getUniqueId().toString());
    question.addProperty("name", player.getUsername());
    var response = http.send(
        HttpRequest.newBuilder(joinUrl)
            .timeout(Duration.ofSeconds(15))
            .header("Authorization", "Bearer " + token)
            .header("Content-Type", "application/json")
            .POST(HttpRequest.BodyPublishers.ofString(question.toString()))
            .build(),
        BodyHandlers.ofString());
    if (response.statusCode() == 401) throw new IOException("doodcraft did not accept PROXY_TOKEN");
    JsonObject answer = new Gson().fromJson(response.body(), JsonObject.class);
    if (response.statusCode() != 200) throw new Refused(answer.get("error").getAsString());

    RegisteredServer world = register(
        answer.get("name").getAsString(), answer.get("host").getAsString(), answer.get("port").getAsInt());
    while (player.isActive() && System.nanoTime() < deadline) {
      try {
        world.ping(PING).get();
        return world;
      } catch (ExecutionException notYet) {
        Thread.sleep(300);
      }
    }
    throw new Refused(answer.get("title").getAsString() + " is still waking up. Try again in a few seconds.");
  }

  private synchronized RegisteredServer register(String name, String host, int port) {
    ServerInfo info = new ServerInfo(name, new InetSocketAddress(host, port));
    RegisteredServer known = proxy.getServer(name).orElse(null);
    if (known != null && known.getServerInfo().equals(info)) return known;
    if (known != null) proxy.unregisterServer(known.getServerInfo());
    return proxy.registerServer(info);
  }

  @Subscribe
  public void onChoose(PlayerChooseInitialServerEvent event) {
    event.setInitialServer(admitted.get(event.getPlayer()));
  }

  /** Stops /server from being a way into the other worlds. */
  @Subscribe
  public void onConnect(ServerPreConnectEvent event) {
    if (!event.getOriginalServer().equals(admitted.get(event.getPlayer()))) {
      event.setResult(ServerPreConnectEvent.ServerResult.denied());
    }
  }

  @Subscribe
  public void onDisconnect(DisconnectEvent event) {
    admitted.remove(event.getPlayer());
  }
}
