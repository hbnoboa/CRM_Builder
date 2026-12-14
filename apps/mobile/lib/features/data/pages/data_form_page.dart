import 'dart:async';
import 'dart:convert';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:uuid/uuid.dart';
import 'package:crm_mobile/core/location/geolocation_service.dart';
import 'package:crm_mobile/core/theme/app_colors_extension.dart';
import 'package:crm_mobile/core/permissions/permission_provider.dart';
import 'package:crm_mobile/core/field_rules/field_rule_evaluator.dart';
import 'package:crm_mobile/core/network/plan_errors.dart';
import 'package:crm_mobile/features/data/data/data_repository.dart';
import 'package:crm_mobile/features/data/data/form_draft_store.dart';
import 'package:crm_mobile/features/data/widgets/dynamic_field.dart';
import 'package:crm_mobile/features/data/widgets/sub_entity_section.dart';
import 'package:crm_mobile/shared/utils/select_normalize.dart';

/// Dynamic form for creating/editing entity data records.
/// Renders form fields based on entity.fields JSON schema.
/// Supports dynamic field rules for conditional required/visible/default.
class DataFormPage extends ConsumerStatefulWidget {
  const DataFormPage({
    super.key,
    required this.entitySlug,
    this.recordId,
    this.parentRecordId,
  });

  final String entitySlug;
  final String? recordId;
  final String? parentRecordId;

  bool get isEditing => recordId != null;

  @override
  ConsumerState<DataFormPage> createState() => _DataFormPageState();
}

class _DataFormPageState extends ConsumerState<DataFormPage> with WidgetsBindingObserver {
  final _formKey = GlobalKey<FormState>();

  // Ficha em andamento: a cada pausa o que foi preenchido e gravado no aparelho como
  // "Em andamento" (_draft) e sobe sozinho quando houver sinal. Bateria acabando ou app
  // fechado nao perdem nada; "Concluir" cobra os obrigatorios e fecha a ficha.
  bool _isDraftRecord = false;
  bool _draftActive = false;
  bool _autosaving = false;
  Timer? _autosaveTimer;
  DateTime? _autosavedAt;
  /// Ficha em andamento vai ao servidor no maximo a cada 30 s (no aparelho, a cada pausa).
  static const _serverInterval = Duration(seconds: 30);
  Timer? _serverTimer;
  DateTime? _lastDbSave;
  bool get _canAutosave => !widget.isEditing || _isDraftRecord;
  final Map<String, dynamic> _values = {};
  Map<String, dynamic> _initialValues = {};
  /// Versao de cada campo na chave do widget: muda quando o valor vem de fora da digitacao
  /// (preenchimento automatico, campo calculado, escolha). Recriar o campo a cada letra
  /// tirava o foco do teclado.
  final Map<String, int> _fieldRev = {};
  Timer? _rebuildTimer;
  /// Campos de escolha (sem teclado): recriados quando o valor muda, como antes.
  static const _pickerTypes = {
    'BOOLEAN', 'SELECT', 'API_SELECT', 'MULTI_SELECT', 'DATE', 'DATETIME', 'TIME', 'IMAGE',
    'FILE', 'RATING', 'COLOR', 'SLIDER', 'ARRAY', 'RELATION', 'MAP', 'ZONE_DIAGRAM', 'HIDDEN',
  };
  bool _isLoading = false;
  bool _isInitialized = false;
  bool _saved = false;
  List<dynamic> _fields = [];
  String _entityName = '';
  String _entityId = '';
  bool _captureLocation = false;
  FieldRuleEvaluator? _ruleEvaluator;

  /// Record ID - either from widget (editing) or pre-generated UUID (new record).
  /// Pre-generating allows image uploads to reference the correct record.
  late final String _recordId;

  @override
  void initState() {
    super.initState();
    // Generate record ID upfront so image uploads can reference it
    _recordId = widget.recordId ?? const Uuid().v4();
    WidgetsBinding.instance.addObserver(this);
    _loadData();
  }

  @override
  void dispose() {
    _autosaveTimer?.cancel();
    _rebuildTimer?.cancel();
    _serverTimer?.cancel();
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  /// App indo para segundo plano (trocou de app, tela apagou, bateria acabando): grava ja.
  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.paused || state == AppLifecycleState.inactive) {
      _autosaveTimer?.cancel();
      _autosave(force: true);
    }
  }

  void _scheduleAutosave() {
    if (!_canAutosave || _saved) return;
    _autosaveTimer?.cancel();
    _autosaveTimer = Timer(const Duration(seconds: 2), _autosave);
  }

  /// O que vai para o registro: so os campos que o cargo edita, selects com o valor puro.
  Map<String, dynamic> _dataToSend() {
    final editableFields = ref.read(permissionsProvider).getEditableFields(widget.entitySlug);
    return normalizeSelectValues(
      editableFields != null
          ? Map<String, dynamic>.fromEntries(
              _values.entries.where((e) => editableFields.contains(e.key)),
            )
          : Map<String, dynamic>.from(_values),
      _fields,
    );
  }

  /// Ficha em andamento. A cada pausa grava no aparelho (arquivo, nao vai ao servidor).
  /// No banco que sincroniza com o servidor: na primeira pausa (a ficha ja aparece "Em
  /// andamento"), depois no maximo a cada 30 s, e na hora com [force] (sair da ficha, app
  /// em segundo plano).
  Future<void> _autosave({bool force = false}) async {
    if (_autosaving || _saved || !mounted || !_canAutosave || !_isInitialized) return;
    if (!_hasUnsavedChanges) return;
    final data = {..._dataToSend(), '_draft': true};
    final sinceDb = _lastDbSave == null ? null : DateTime.now().difference(_lastDbSave!);
    if (!force && _draftActive && sinceDb != null && sinceDb < _serverInterval) {
      await FormDraftStore.save(_recordId, data);
      _serverTimer ??= Timer(_serverInterval - sinceDb, () {
        _serverTimer = null;
        _autosave(force: true);
      });
      if (mounted) setState(() => _autosavedAt = DateTime.now());
      return;
    }
    _serverTimer?.cancel();
    _serverTimer = null;
    _autosaving = true;
    try {
      final repo = ref.read(dataRepositoryProvider);
      if (_draftActive) {
        await repo.updateRecord(entitySlug: widget.entitySlug, recordId: _recordId, data: data);
      } else {
        await repo.createRecord(
          entitySlug: widget.entitySlug,
          data: data,
          parentRecordId: widget.parentRecordId,
          id: _recordId,
        );
        _draftActive = true;
      }
      _lastDbSave = DateTime.now();
      _initialValues = Map<String, dynamic>.from(_values);
      await FormDraftStore.remove(_recordId);
      if (mounted) setState(() => _autosavedAt = DateTime.now());
    } catch (e) {
      debugPrint('[DataForm] Salvamento automatico falhou: $e');
    } finally {
      _autosaving = false;
    }
  }

  Future<void> _loadData() async {
    final repo = ref.read(dataRepositoryProvider);

    // Load entity definition
    final entity = await repo.getEntity(widget.entitySlug);
    if (entity == null) return;

    _entityName = entity['name'] as String? ?? widget.entitySlug;
    _entityId = entity['id'] as String? ?? '';

    try {
      _fields = jsonDecode(entity['fields'] as String? ?? '[]');
    } catch (_) {}

    try {
      final settings = jsonDecode(entity['settings'] as String? ?? '{}');
      if (settings is Map<String, dynamic>) {
        _captureLocation = settings['captureLocation'] == true;

        // Sort fields by gridRow to match web form layout order.
        // Fields with gridRow > 0 come first (sorted ascending),
        // fields without gridRow (0 or null) keep their original order at the end.
        final withRow = <dynamic>[];
        final withoutRow = <dynamic>[];
        for (final f in _fields) {
          final row = (f as Map<String, dynamic>)['gridRow'];
          if (row is int && row > 0) {
            withRow.add(f);
          } else {
            withoutRow.add(f);
          }
        }
        withRow.sort((a, b) {
          final ra = ((a as Map<String, dynamic>)['gridRow'] as int?) ?? 0;
          final rb = ((b as Map<String, dynamic>)['gridRow'] as int?) ?? 0;
          return ra.compareTo(rb);
        });
        _fields = [...withRow, ...withoutRow];
      }
    } catch (_) {}

    // Load field rules for this entity
    if (_entityId.isNotEmpty) {
      _ruleEvaluator = await FieldRuleEvaluator.loadForEntity(_entityId);
    }

    // Ficha em andamento: o que ficou so no aparelho (app fechou antes de ir ao banco)
    Map<String, dynamic>? recovered;
    // If editing, load existing record
    if (widget.isEditing) {
      final record = await repo.getRecord(widget.recordId!);
      if (record != null) {
        try {
          final data = jsonDecode(record['data'] as String? ?? '{}');
          if (data is Map<String, dynamic>) {
            _values.addAll(data);
            _isDraftRecord = data['_draft'] == true;
            _draftActive = _isDraftRecord;
            _values.remove('_draft');
          }
        } catch (_) {}
        if (_isDraftRecord) {
          recovered = await FormDraftStore.load(
            widget.recordId!,
            notBefore: DateTime.tryParse(record['updatedAt']?.toString() ?? ''),
          );
        }
      }
    } else {
      // Initialize new records with field default values
      for (final field in _fields) {
        final f = field as Map<String, dynamic>;
        final slug = f['slug'] as String? ?? '';

        // First check field rules for defaults
        if (_ruleEvaluator != null && slug.isNotEmpty) {
          final ruleDefault = _ruleEvaluator!.getDefaultValue(slug, _values);
          if (ruleDefault != null && !_values.containsKey(slug)) {
            _values[slug] = ruleDefault;
            continue;
          }
        }

        // Then check static field default
        final defaultValue = f['default'];
        if (slug.isNotEmpty && defaultValue != null && !_values.containsKey(slug)) {
          _values[slug] = defaultValue;
        }
      }
    }

    _initialValues = Map<String, dynamic>.from(_values);
    if (recovered != null) {
      // Fica como alteracao nao salva: a proxima gravacao leva ao banco
      _values.addAll(recovered..remove('_draft'));
    }
    if (!mounted) return;
    setState(() => _isInitialized = true);
    if (recovered != null) {
      _scheduleAutosave();
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('Recuperamos o que estava preenchido só no aparelho.')),
      );
    }
  }

  /// Check if a field is required (static required + dynamic rules)
  bool _isFieldRequired(Map<String, dynamic> field) {
    final slug = field['slug'] as String? ?? '';

    // Static required from field definition
    if (field['required'] == true) return true;

    // Dynamic required from rules
    if (_ruleEvaluator != null && slug.isNotEmpty) {
      return _ruleEvaluator!.isFieldRequired(slug, _values);
    }

    return false;
  }

  /// Check if a field is visible (static + dynamic rules)
  bool _isFieldVisible(Map<String, dynamic> field) {
    final slug = field['slug'] as String? ?? '';

    // Dynamic visibility from rules
    if (_ruleEvaluator != null && slug.isNotEmpty) {
      return _ruleEvaluator!.isFieldVisible(slug, _values);
    }

    return true;
  }

  void _bumpFields(Iterable<String> slugs) {
    for (final slug in slugs) {
      _fieldRev[slug] = (_fieldRev[slug] ?? 0) + 1;
    }
  }

  /// Update computed fields when values change. Devolve os campos que mudaram.
  Set<String> _updateComputedFields() {
    final changed = <String>{};
    if (_ruleEvaluator == null) return changed;

    for (final field in _fields) {
      final f = field as Map<String, dynamic>;
      final slug = f['slug'] as String? ?? '';
      if (slug.isEmpty) continue;

      final computed = _ruleEvaluator!.getComputedValue(slug, _values);
      if (computed != null && computed != _values[slug]) {
        _values[slug] = computed;
        changed.add(slug);
      }
    }
    return changed;
  }

  bool get _hasUnsavedChanges {
    if (_saved) return false;
    if (_initialValues.length != _values.length) return true;
    for (final key in _values.keys) {
      if (_values[key]?.toString() != _initialValues[key]?.toString()) {
        return true;
      }
    }
    return false;
  }

  Future<void> _handleSubmit() async {
    if (!_formKey.currentState!.validate()) return;

    final perms = ref.read(permissionsProvider);
    final editableFields = perms.getEditableFields(widget.entitySlug);

    // Check required fields have values (skip non-editable fields)
    final missingFields = <String>[];
    for (final field in _fields) {
      final f = field as Map<String, dynamic>;
      final type = (f['type'] as String? ?? '').toUpperCase().replaceAll('-', '_');
      if (type == 'SUB_ENTITY' || type == 'SECTION' || type == 'SECTION_TITLE') continue;

      final slug = f['slug'] as String? ?? '';

      // Skip required check for non-visible fields
      if (!_isFieldVisible(f)) continue;

      // Skip required check for fields the user cannot edit
      if (editableFields != null && !editableFields.contains(slug)) continue;

      // Check if required (static + dynamic)
      if (!_isFieldRequired(f)) continue;

      final value = _values[slug];
      if (value == null || value.toString().trim().isEmpty) {
        missingFields.add(f['label'] as String? ?? f['name'] as String? ?? slug);
      }
    }

    if (missingFields.isNotEmpty) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text('Campos obrigatorios: ${missingFields.join(', ')}'),
          ),
        );
      }
      return;
    }

    // Validate with custom field rules
    if (_ruleEvaluator != null) {
      for (final field in _fields) {
        final f = field as Map<String, dynamic>;
        final slug = f['slug'] as String? ?? '';
        if (slug.isEmpty || !_isFieldVisible(f)) continue;

        final error = _ruleEvaluator!.validateField(slug, _values[slug], _values);
        if (error != null) {
          if (mounted) {
            ScaffoldMessenger.of(context).showSnackBar(
              SnackBar(content: Text(error)),
            );
          }
          return;
        }
      }
    }

    // Dismiss keyboard before submitting
    FocusScope.of(context).unfocus();

    _autosaveTimer?.cancel();
    _serverTimer?.cancel();
    _serverTimer = null;
    setState(() => _isLoading = true);
    // Um salvamento automatico ainda gravando: espera (senao a conclusao chega antes do registro)
    while (_autosaving) {
      await Future<void>.delayed(const Duration(milliseconds: 100));
    }
    final finishingDraft = _draftActive;

    try {
      final repo = ref.read(dataRepositoryProvider);

      // Only send editable fields to avoid overwriting restricted data.
      // Normaliza selects para o `value` puro (fidelidade de dado, igual a web).
      final dataToSend = normalizeSelectValues(
        editableFields != null
            ? Map<String, dynamic>.fromEntries(
                _values.entries.where((e) => editableFields.contains(e.key)),
              )
            : Map<String, dynamic>.from(_values),
        _fields,
      );

      // Auto-capture geolocation if entity has captureLocation enabled
      // Injected after permission filtering so _geolocation is always included
      if (_captureLocation) {
        try {
          final locationData = await GeolocationService.captureLocation();
          dataToSend['_geolocation'] = locationData;
        } catch (e) {
          debugPrint('[DataForm] Falha ao capturar localizacao: $e');
        }
      }

      if (finishingDraft) {
        // Concluir o que estava em andamento
        dataToSend['_draft'] = false;
        await repo.updateRecord(
          entitySlug: widget.entitySlug,
          recordId: _recordId,
          data: dataToSend,
        );
      } else if (widget.isEditing) {
        await repo.updateRecord(
          entitySlug: widget.entitySlug,
          recordId: widget.recordId!,
          data: dataToSend,
        );
      } else {
        await repo.createRecord(
          entitySlug: widget.entitySlug,
          data: dataToSend,
          parentRecordId: widget.parentRecordId,
          id: _recordId, // Use pre-generated ID so image uploads can reference it
        );
      }

      _saved = true;
      await FormDraftStore.remove(_recordId);
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(
              finishingDraft
                  ? 'Registro concluido'
                  : widget.isEditing
                      ? 'Registro atualizado'
                      : 'Registro criado',
            ),
          ),
        );
        context.pop();
      }
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(PlanErrors.message(e, 'Erro ao salvar: $e'))),
        );
      }
    } finally {
      if (mounted) setState(() => _isLoading = false);
    }
  }

  List<Widget> _buildSubEntitySections() {
    final subFields = _fields.where(
      (f) => (f as Map<String, dynamic>)['type']?.toString().toUpperCase().replaceAll('-', '_') == 'SUB_ENTITY',
    );
    if (subFields.isEmpty) return [];

    return [
      const Divider(height: 32),
      ...subFields.map<Widget>((field) {
        final f = field as Map<String, dynamic>;
        final subEntitySlug = f['subEntitySlug'] as String? ?? '';
        final subEntityId = f['subEntityId'] as String? ?? '';
        final label = f['label'] as String? ?? f['name'] as String? ?? '';
        final displayFields = (f['subEntityDisplayFields'] as List<dynamic>?)
            ?.map((e) => e.toString())
            .toList();

        if (subEntitySlug.isEmpty || subEntityId.isEmpty) {
          return const SizedBox.shrink();
        }

        return Padding(
          padding: const EdgeInsets.only(bottom: 8),
          child: SubEntitySection(
            parentRecordId: widget.recordId!,
            subEntitySlug: subEntitySlug,
            subEntityId: subEntityId,
            subEntityDisplayFields: displayFields,
            label: label,
          ),
        );
      }),
    ];
  }

  @override
  Widget build(BuildContext context) {
    if (!_isInitialized) {
      return Scaffold(
        appBar: AppBar(),
        body: const Center(child: CircularProgressIndicator()),
      );
    }

    return PopScope(
      canPop: !_hasUnsavedChanges && !_canAutosave,
      onPopInvokedWithResult: (didPop, _) async {
        if (didPop) return;
        // Ficha em andamento: sair grava o que falta e a ficha fica na lista para continuar
        if (_canAutosave) {
          _autosaveTimer?.cancel();
          await _autosave(force: true);
          if (!context.mounted) return;
          if (_draftActive) {
            ScaffoldMessenger.of(context).showSnackBar(
              const SnackBar(content: Text('Ficou em andamento. Continue quando quiser.')),
            );
          }
          Navigator.of(context).pop();
          return;
        }
        final discard = await showDialog<bool>(
          context: context,
          builder: (ctx) => AlertDialog(
            title: const Text('Descartar alteracoes?'),
            content: const Text(
              'Voce tem alteracoes nao salvas. Deseja descarta-las?',
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.of(ctx).pop(false),
                child: const Text('Continuar editando'),
              ),
              TextButton(
                onPressed: () => Navigator.of(ctx).pop(true),
                style: TextButton.styleFrom(
                  foregroundColor: ctx.colors.destructive,
                ),
                child: const Text('Descartar'),
              ),
            ],
          ),
        );
        if (discard == true && context.mounted) {
          Navigator.of(context).pop();
        }
      },
      child: Scaffold(
      appBar: AppBar(
        title: Text(
          widget.isEditing ? 'Editar $_entityName' : 'Novo $_entityName',
        ),
        leading: IconButton(
          icon: const Icon(Icons.close),
          onPressed: () {
            if (_hasUnsavedChanges || _canAutosave) {
              // Trigger the PopScope handler
              Navigator.of(context).maybePop();
            } else {
              context.pop();
            }
          },
        ),
        actions: [
          TextButton(
            onPressed: _isLoading ? null : _handleSubmit,
            child: _isLoading
                ? const SizedBox(
                    width: 20,
                    height: 20,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                : Text(_draftActive ? 'Concluir' : 'Salvar'),
          ),
        ],
      ),
      body: Builder(
        builder: (context) {
          final perms = ref.watch(permissionsProvider);
          final visibleFields = perms.getVisibleFields(widget.entitySlug);
          final editableFields = perms.getEditableFields(widget.entitySlug);

          return Form(
            key: _formKey,
            child: ListView(
              padding: const EdgeInsets.all(16),
              children: [
                if (_autosavedAt != null || _isDraftRecord)
                  Padding(
                    key: const ValueKey('autosave-banner'),
                    padding: const EdgeInsets.only(bottom: 12),
                    child: Row(
                      children: [
                        Icon(Icons.cloud_done_outlined, size: 16, color: Theme.of(context).colorScheme.onSurfaceVariant),
                        const SizedBox(width: 6),
                        Expanded(
                          child: Text(
                            _autosavedAt != null
                                ? 'Salvo no aparelho às ${TimeOfDay.fromDateTime(_autosavedAt!).format(context)} (em andamento até concluir)'
                                : 'Em andamento: continue e toque em Concluir',
                            style: Theme.of(context).textTheme.bodySmall?.copyWith(
                                  color: Theme.of(context).colorScheme.onSurfaceVariant,
                                ),
                          ),
                        ),
                      ],
                    ),
                  ),
                ..._fields
                    .where((f) {
                      final fieldMap = f as Map<String, dynamic>;
                      final type = (fieldMap['type']?.toString().toUpperCase() ?? '').replaceAll('-', '_');
                      if (type == 'SUB_ENTITY') return false;

                      // Field-level permissions: hide non-visible fields
                      if (visibleFields != null) {
                        final slug = fieldMap['slug'] as String? ?? '';
                        // Allow SECTION type to pass through (it's a visual element, not a data field)
                        if (type != 'SECTION' && type != 'SECTION_TITLE' && !visibleFields.contains(slug)) return false;
                      }

                      // Dynamic visibility from field rules
                      if (!_isFieldVisible(fieldMap)) return false;

                      return true;
                    })
                    .map<Widget>((field) {
                  final fieldMap = field as Map<String, dynamic>;
                  final type = (fieldMap['type']?.toString().toUpperCase() ?? '').replaceAll('-', '_');
                  final slug = fieldMap['slug'] as String? ?? '';

                  // SECTION type: render as centered title
                  if (type == 'SECTION' || type == 'SECTION_TITLE') {
                    final label = fieldMap['label'] as String? ?? fieldMap['name'] as String? ?? '';
                    return Padding(
                      padding: const EdgeInsets.only(top: 16, bottom: 8),
                      child: Column(
                        children: [
                          const Divider(),
                          const SizedBox(height: 8),
                          Text(
                            label,
                            style: Theme.of(context).textTheme.titleMedium?.copyWith(
                              fontWeight: FontWeight.bold,
                              color: Theme.of(context).colorScheme.primary,
                            ),
                            textAlign: TextAlign.center,
                          ),
                          const SizedBox(height: 8),
                        ],
                      ),
                    );
                  }

                  final canEdit = editableFields == null || editableFields.contains(slug);

                  // Add dynamic required indicator
                  final isRequired = _isFieldRequired(fieldMap);
                  final fieldWithRequired = Map<String, dynamic>.from(fieldMap);
                  if (isRequired && fieldWithRequired['required'] != true) {
                    fieldWithRequired['required'] = true;
                  }

                  final fieldValue = _values[slug];
                  // TextFormField le o initialValue uma vez: a chave muda so quando o valor vem
                  // de fora da digitacao (_fieldRev), para o campo mostrar o novo valor
                  final fieldKey = ValueKey('field-$slug-${_fieldRev[slug] ?? 0}');
                  final fieldType = (fieldMap['type'] as String? ?? 'text').toUpperCase().replaceAll('-', '_');

                  // A chave fica no filho direto da lista: quando entra o aviso "Salvo no
                  // aparelho" ou um campo aparece/some acima, os campos mudam de posicao e,
                  // sem chave aqui, eram recriados (o teclado fechava no meio da digitacao)
                  return Padding(
                    key: fieldKey,
                    padding: const EdgeInsets.only(bottom: 16),
                    child: DynamicFieldInput(
                      field: fieldWithRequired,
                      value: fieldValue,
                      enabled: canEdit,
                      allFields: _fields,
                      entitySlug: widget.entitySlug,
                      recordId: _recordId,
                      onChanged: (value) {
                        final wasDirty = _hasUnsavedChanges;
                        _values[slug] = value;
                        // Update computed fields when any value changes
                        final computed = _updateComputedFields();
                        _bumpFields(computed);
                        final typing = !_pickerTypes.contains(fieldType);
                        if (!typing) _bumpFields([slug]);
                        _rebuildTimer?.cancel();
                        if (typing && computed.isEmpty && wasDirty == _hasUnsavedChanges) {
                          // Digitando: o campo ja mostra a letra; o resto do formulario
                          // (regras de exibicao) redesenha numa pausa, nao a cada letra
                          _rebuildTimer = Timer(const Duration(milliseconds: 300), () {
                            if (mounted) setState(() {});
                          });
                        } else {
                          setState(() {});
                        }
                        _scheduleAutosave();
                      },
                      onAutoFill: (updates) {
                        setState(() {
                          _values.addAll(updates);
                          _bumpFields(updates.keys);
                          _bumpFields(_updateComputedFields());
                        });
                        _scheduleAutosave();
                      },
                    ),
                  );
                }),
            // Sub-entity sections (only when editing - child records need parent to exist)
            if (widget.isEditing)
              ..._buildSubEntitySections(),
            const SizedBox(height: 16),
            SizedBox(
              height: 48,
              child: ElevatedButton(
                onPressed: _isLoading ? null : _handleSubmit,
                child: _isLoading
                    ? SizedBox(
                        width: 20,
                        height: 20,
                        child: CircularProgressIndicator(
                          strokeWidth: 2,
                          color: Theme.of(context).colorScheme.onPrimary,
                        ),
                      )
                    : Text(_draftActive ? 'Concluir' : widget.isEditing ? 'Salvar alteracoes' : 'Criar'),
              ),
            ),
              ],
            ),
          );
        },
      ),
    ),
    );
  }
}
