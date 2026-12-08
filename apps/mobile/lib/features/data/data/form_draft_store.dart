import 'dart:convert';
import 'dart:io';

import 'package:path_provider/path_provider.dart';

/// Copia LOCAL da ficha em andamento (um arquivo JSON por registro em `form_drafts/`).
/// O formulario grava aqui a cada pausa; no banco que sincroniza com o servidor grava no
/// maximo a cada 30 s. Se o app morrer no meio (bateria), o que ficou so aqui volta ao
/// abrir a ficha. Apagado a cada gravacao no banco e ao concluir.
class FormDraftStore {
  static Future<File> _file(String recordId) async {
    final base = await getApplicationDocumentsDirectory();
    final dir = Directory('${base.path}/form_drafts');
    if (!await dir.exists()) await dir.create(recursive: true);
    final safe = recordId.replaceAll(RegExp(r'[^A-Za-z0-9_.-]'), '_');
    return File('${dir.path}/$safe.json');
  }

  static Future<void> save(String recordId, Map<String, dynamic> data) async {
    try {
      final f = await _file(recordId);
      await f.writeAsString(jsonEncode({
        'savedAt': DateTime.now().toUtc().toIso8601String(),
        'data': data,
      }),);
    } catch (_) {}
  }

  /// Os dados guardados, se forem mais novos que [notBefore] (ultima gravacao no banco).
  static Future<Map<String, dynamic>?> load(String recordId, {DateTime? notBefore}) async {
    try {
      final f = await _file(recordId);
      if (!await f.exists()) return null;
      final raw = jsonDecode(await f.readAsString());
      if (raw is! Map<String, dynamic>) return null;
      final savedAt = DateTime.tryParse(raw['savedAt'] as String? ?? '');
      if (notBefore != null && savedAt != null && savedAt.isBefore(notBefore)) return null;
      final data = raw['data'];
      return data is Map<String, dynamic> ? data : null;
    } catch (_) {
      return null;
    }
  }

  static Future<void> remove(String recordId) async {
    try {
      final f = await _file(recordId);
      if (await f.exists()) await f.delete();
    } catch (_) {}
  }
}
