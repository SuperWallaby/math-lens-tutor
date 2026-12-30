import 'package:flutter/material.dart';

import '../layout/tablet_layout.dart';
import '../services/api_client.dart';
import '../theme/app_design_system.dart';
import '../widgets/app_card.dart';

class StuckWrongInput {
  const StuckWrongInput({
    required this.title,
    required this.prompt,
    required this.studentAnswer,
    required this.feedback,
  });

  final String title;
  final String prompt;
  final String studentAnswer;
  final String feedback;

  Map<String, String> toJson() => {
        'title': title,
        'prompt': prompt,
        'studentAnswer': studentAnswer,
        'feedback': feedback,
      };
}

class StuckHelpQuestion {
  const StuckHelpQuestion({
    required this.id,
    required this.kind,
    required this.prompt,
    required this.options,
  });

  factory StuckHelpQuestion.fromJson(Map<String, dynamic> json) {
    final options = ((json['options'] as List?) ?? [])
        .whereType<Map>()
        .map((item) => item.cast<String, dynamic>())
        .map(
          (item) => StuckHelpOption(
            id: item['id'] as String? ?? '',
            label: item['label'] as String? ?? '',
          ),
        )
        .where((item) => item.id.isNotEmpty && item.label.isNotEmpty)
        .toList();
    return StuckHelpQuestion(
      id: json['id'] as String? ?? '',
      kind: json['kind'] as String? ?? 'choice',
      prompt: json['prompt'] as String? ?? '',
      options: options,
    );
  }

  final String id;
  final String kind;
  final String prompt;
  final List<StuckHelpOption> options;

  bool get isText => kind == 'text';
}

class StuckHelpOption {
  const StuckHelpOption({required this.id, required this.label});

  final String id;
  final String label;
}

class StuckHelpScreen extends StatefulWidget {
  const StuckHelpScreen({
    super.key,
    required this.apiClient,
    required this.concept,
    required this.wrongs,
  });

  final ApiClient apiClient;
  final String concept;
  final List<StuckWrongInput> wrongs;

  @override
  State<StuckHelpScreen> createState() => _StuckHelpScreenState();
}

class _StuckHelpScreenState extends State<StuckHelpScreen> {
  bool _loading = true;
  bool _submitting = false;
  String? _error;
  List<StuckHelpQuestion> _questions = const [];
  final Map<String, String> _choices = {};
  final TextEditingController _note = TextEditingController();
  String? _cause;
  String? _remedy;

  @override
  void initState() {
    super.initState();
    _loadSurvey();
  }

  @override
  void dispose() {
    _note.dispose();
    super.dispose();
  }

  List<Map<String, String>> get _wrongPayload =>
      widget.wrongs.map((item) => item.toJson()).toList();

  Future<void> _loadSurvey() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final body = await widget.apiClient.requestStuckHelp(
        action: 'survey',
        concept: widget.concept,
        wrongs: _wrongPayload,
      );
      final questions = ((body['questions'] as List?) ?? [])
          .whereType<Map>()
          .map((item) => StuckHelpQuestion.fromJson(item.cast<String, dynamic>()))
          .where((item) => item.prompt.isNotEmpty)
          .toList();
      if (questions.isEmpty) {
        throw ApiException('질문을 만들지 못했습니다.');
      }
      if (!mounted) return;
      setState(() => _questions = questions);
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() => _error = e.message);
    } catch (e) {
      if (!mounted) return;
      setState(() => _error = '질문을 만들지 못했습니다.');
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  bool get _canSubmit {
    if (_submitting) return false;
    for (final question in _questions) {
      if (question.isText) continue;
      if ((_choices[question.id] ?? '').isEmpty) return false;
    }
    return _questions.isNotEmpty;
  }

  Future<void> _submit() async {
    if (!_canSubmit) return;
    setState(() {
      _submitting = true;
      _error = null;
    });
    try {
      final answers = <Map<String, String>>[];
      for (final question in _questions) {
        final answer = question.isText
            ? _note.text.trim()
            : (_choices[question.id] ?? '');
        if (answer.isEmpty) continue;
        answers.add({'question': question.prompt, 'answer': answer});
      }
      final body = await widget.apiClient.requestStuckHelp(
        action: 'comment',
        concept: widget.concept,
        wrongs: _wrongPayload,
        answers: answers,
      );
      if (!mounted) return;
      setState(() {
        _cause = body['cause'] as String? ?? '';
        _remedy = body['remedy'] as String? ?? '';
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() => _error = e.message);
    } catch (e) {
      if (!mounted) return;
      setState(() => _error = '원인과 해법을 만들지 못했습니다.');
    } finally {
      if (mounted) setState(() => _submitting = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: AppColors.background,
      appBar: AppBar(
        backgroundColor: AppColors.surface,
        foregroundColor: AppColors.text,
        title: const Text('도움 받기'),
      ),
      body: SafeArea(
        child: TabletBody(
          child: _loading
              ? const Center(child: CircularProgressIndicator())
              : ListView(
                  padding: TabletLayout.pagePadding(context),
                  children: [
                    Text(
                      widget.concept,
                      style: const TextStyle(
                        color: AppColors.accent,
                        fontWeight: FontWeight.w800,
                        fontSize: 13,
                      ),
                    ),
                    const SizedBox(height: AppSpacing.xs),
                    Text(
                      _cause == null
                          ? '어디서 막혔는지 알려 주세요.'
                          : '같은 곳에서 반복된 이유예요.',
                      style: const TextStyle(
                        color: AppColors.text,
                        fontSize: 20,
                        fontWeight: FontWeight.w900,
                      ),
                    ),
                    const SizedBox(height: AppSpacing.lg),
                    if (_error != null) ...[
                      Text(
                        _error!,
                        style: const TextStyle(color: AppColors.accent, height: 1.4),
                      ),
                      const SizedBox(height: AppSpacing.md),
                      if (_questions.isEmpty)
                        FilledButton(
                          onPressed: _loadSurvey,
                          child: const Text('다시 불러오기'),
                        ),
                    ],
                    if (_cause != null) ...[
                      _CommentBlock(title: '원인', body: _cause!),
                      const SizedBox(height: AppSpacing.sm),
                      _CommentBlock(title: '해법', body: _remedy ?? ''),
                      const SizedBox(height: AppSpacing.lg),
                      SizedBox(
                        width: double.infinity,
                        child: OutlinedButton(
                          onPressed: () => Navigator.of(context).pop(),
                          child: const Text('결과로 돌아가기'),
                        ),
                      ),
                    ] else ...[
                      for (final question in _questions) ...[
                        _QuestionBlock(
                          question: question,
                          selected: _choices[question.id],
                          note: _note,
                          onSelect: (label) {
                            setState(() => _choices[question.id] = label);
                          },
                        ),
                        const SizedBox(height: AppSpacing.md),
                      ],
                      SizedBox(
                        width: double.infinity,
                        child: FilledButton(
                          onPressed: _canSubmit ? _submit : null,
                          style: AppButtonStyles.filledKeyAction(
                            backgroundColor: AppColors.primaryDark,
                            foregroundColor: Colors.white,
                          ),
                          child: Text(_submitting ? '정리하는 중…' : '원인 보기'),
                        ),
                      ),
                    ],
                    const SizedBox(height: AppSpacing.md),
                  ],
                ),
        ),
      ),
    );
  }
}

class _QuestionBlock extends StatelessWidget {
  const _QuestionBlock({
    required this.question,
    required this.selected,
    required this.note,
    required this.onSelect,
  });

  final StuckHelpQuestion question;
  final String? selected;
  final TextEditingController note;
  final ValueChanged<String> onSelect;

  @override
  Widget build(BuildContext context) {
    return AppCard(
      padding: const EdgeInsets.all(AppSpacing.lg),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            question.prompt,
            style: const TextStyle(
              color: AppColors.text,
              fontWeight: FontWeight.w800,
              fontSize: 15,
              height: 1.4,
            ),
          ),
          const SizedBox(height: AppSpacing.sm),
          if (question.isText)
            TextField(
              controller: note,
              minLines: 3,
              maxLines: 5,
              decoration: const InputDecoration(
                hintText: '공식은 아는데, 어디부터 손대야 할지 모르겠어요',
              ),
            )
          else
            for (final option in question.options)
              Padding(
                padding: const EdgeInsets.only(bottom: 8),
                child: _ChoiceTile(
                  label: option.label,
                  selected: selected == option.label,
                  onTap: () => onSelect(option.label),
                ),
              ),
        ],
      ),
    );
  }
}

class _ChoiceTile extends StatelessWidget {
  const _ChoiceTile({
    required this.label,
    required this.selected,
    required this.onTap,
  });

  final String label;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return Material(
      color: selected
          ? AppColors.primary.withValues(alpha: 0.18)
          : const Color(0x66FFFFFF),
      borderRadius: BorderRadius.circular(AppRadii.md),
      child: InkWell(
        onTap: onTap,
        borderRadius: BorderRadius.circular(AppRadii.md),
        child: Container(
          width: double.infinity,
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(AppRadii.md),
            border: Border.all(
              color: selected ? AppColors.primaryDark : AppColors.border,
            ),
          ),
          child: Text(
            label,
            style: TextStyle(
              color: AppColors.text,
              fontWeight: selected ? FontWeight.w800 : FontWeight.w600,
              height: 1.35,
            ),
          ),
        ),
      ),
    );
  }
}

class _CommentBlock extends StatelessWidget {
  const _CommentBlock({required this.title, required this.body});

  final String title;
  final String body;

  @override
  Widget build(BuildContext context) {
    return AppCard(
      padding: const EdgeInsets.all(AppSpacing.lg),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            title,
            style: const TextStyle(
              color: AppColors.primaryDark,
              fontWeight: FontWeight.w800,
              fontSize: 13,
            ),
          ),
          const SizedBox(height: AppSpacing.xs),
          Text(
            body,
            style: const TextStyle(
              color: AppColors.text,
              fontSize: 15,
              height: 1.5,
              fontWeight: FontWeight.w600,
            ),
          ),
        ],
      ),
    );
  }
}
