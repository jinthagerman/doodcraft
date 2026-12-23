<?php
// Runs inside the panel's container: fills an empty test panel and prints what doodcraft needs as JSON.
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

[, $ip, $firstPort, $lastPort, $wingsPort] = $argv;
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
$node = Node::where('name', 'test')->first() ?? Node::create([
    'name' => 'test', 'description' => '', 'scheme' => 'http', 'fqdn' => $ip, 'public' => 1, 'behind_proxy' => 0,
    'maintenance_mode' => 0, 'memory' => 0, 'memory_overallocate' => -1, 'disk' => 0, 'disk_overallocate' => -1,
    'cpu' => 0, 'cpu_overallocate' => -1, 'upload_size' => 256, 'daemon_listen' => $wingsPort,
    'daemon_connect' => $wingsPort, 'daemon_sftp' => 2022, 'daemon_sftp_alias' => '',
    'daemon_base' => '/var/lib/pelican/volumes',
]);
for ($port = (int) $firstPort; $port <= (int) $lastPort; $port++) {
    Allocation::firstOrCreate(['node_id' => $node->id, 'ip' => '0.0.0.0', 'port' => $port]);
}

ApiKey::where('memo', 'doodcraft')->delete();
$key = function (int $type, array $permissions) use ($app, $user) {
    $key = $app->make(KeyCreationService::class)->setKeyType($type)
        ->handle(['user_id' => $user->id, 'memo' => 'doodcraft', 'allowed_ips' => [], 'permissions' => $permissions]);
    return $key->identifier . $key->token;
};
$out['app_key'] = $key(ApiKey::TYPE_APPLICATION, ['server' => 3, 'allocation' => 1, 'egg' => 1]);
$out['client_key'] = $key(ApiKey::TYPE_ACCOUNT, []);
$out['owner'] = $user->id;
$out['node'] = $node->id;
echo json_encode($out);
