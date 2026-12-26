<?php
// Runs with the panel's own code. Makes the panel ready for doodcraft and prints what doodcraft needs as JSON.
// Safe to run again: it only fills in what is missing, and follows a game host that got a new address.
chdir('/var/www/html');
require 'vendor/autoload.php';
$app = require 'bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();

use App\Models\Allocation;
use App\Models\ApiKey;
use App\Models\Egg;
use App\Models\Node;
use App\Models\User;
use App\Services\Api\KeyCreationService;
use App\Services\Eggs\Sharing\EggImporterService;
use App\Services\Users\UserCreationService;

// worldIp: the address worlds listen on. keys: "new" replaces doodcraft's keys, "keep" leaves them alone.
[, $name, $ip, $worldIp, $firstPort, $lastPort, $wingsPort, $keys] = $argv;
$out = [];

$user = User::where('username', 'doodcraft')->first();
if (!$user) {
    $out['password'] = Illuminate\Support\Str::random(24);
    $user = $app->make(UserCreationService::class)->handle([
        'email' => 'doodcraft@example.com', 'username' => 'doodcraft', 'password' => $out['password'], 'root_admin' => true,
    ]);
}
if (!Egg::where('name', 'Paper')->exists()) {
    $app->make(EggImporterService::class)
        ->fromUrl('https://raw.githubusercontent.com/pelican-eggs/minecraft/refs/heads/main/java/paper/egg-paper.yaml');
}
// Doodcraft's own. Importing them again updates them.
foreach (['modpack-egg.yaml', 'move-egg.yaml'] as $egg) {
    $app->make(EggImporterService::class)->fromContent(file_get_contents(__DIR__ . "/$egg"));
}
$node = Node::where('name', $name)->first() ?? Node::create([
    'name' => $name, 'description' => '', 'scheme' => 'http', 'fqdn' => $ip, 'public' => 1, 'behind_proxy' => 0,
    'maintenance_mode' => 0, 'memory' => 0, 'memory_overallocate' => -1, 'disk' => 0, 'disk_overallocate' => -1,
    'cpu' => 0, 'cpu_overallocate' => -1, 'upload_size' => 256, 'daemon_listen' => $wingsPort,
    'daemon_connect' => $wingsPort, 'daemon_sftp' => 2022, 'daemon_sftp_alias' => '',
    'daemon_base' => '/var/lib/pelican/volumes',
]);
if ($node->fqdn !== $ip) {
    $node->update(['fqdn' => $ip]);
}
Allocation::where('node_id', $node->id)->where('ip', '!=', $worldIp)->update(['ip' => $worldIp]);
for ($port = (int) $firstPort; $port <= (int) $lastPort; $port++) {
    Allocation::firstOrCreate(['node_id' => $node->id, 'ip' => $worldIp, 'port' => $port]);
}

if ($keys === 'new') {
    ApiKey::where('memo', 'doodcraft')->delete();
    $key = function (int $type, array $permissions) use ($app, $user) {
        $key = $app->make(KeyCreationService::class)->setKeyType($type)
            ->handle(['user_id' => $user->id, 'memo' => 'doodcraft', 'allowed_ips' => [], 'permissions' => $permissions]);
        return $key->identifier . $key->token;
    };
    $out['app_key'] = $key(ApiKey::TYPE_APPLICATION, ['server' => 3, 'allocation' => 1, 'egg' => 1]);
    $out['client_key'] = $key(ApiKey::TYPE_ACCOUNT, []);
}
$out['owner'] = $user->id;
$out['node'] = $node->id;
echo json_encode($out);
