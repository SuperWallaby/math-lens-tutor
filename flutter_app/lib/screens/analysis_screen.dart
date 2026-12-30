import 'dart:async';
import 'dart:typed_data';

import 'package:flutter/material.dart';

import '../layout/tablet_layout.dart';
import '../models/app_models.dart';
import '../services/api_client.dart';
import '../services/app_prefs.dart';
import '../utils/problem_set_pdf.dart';
import '../widgets/app_card.dart';
import '../widgets/glass.dart';
import '../widgets/mixed_math_text.dart';
import '../widgets/skeleton_box.dart';
import '../widgets/skeleton_lines.dart';
import 'practice_screen.dart';
import '../theme/app_design_system.dart';
import '../theme/app_icons.dart';

const String _weakConceptPlaceholderLegacy = '사진만으로는 부족한 개념을 특정하기 어렵습니다.';
const String _recommendedFocusPlaceholderLegacy =
    '우선 동일 유형 문제를 조금 더 풀며 풀이 과정을 적는 연습을 권합니다.';
const _kStudyReturnUser = 'study_return_user';

List<String> _meaningfulWeakConcepts(List<String> raw) {
  return raw
      .map((s) => s.trim())
      .where((s) => s.isNotEmpty && s != _weakConceptPlaceholderLegacy)
      .toList();
}

List<String> _meaningfulRecommendedFocus(List<String> raw) {
  return raw
      .map((s) => s.trim())
      .where((s) => s.isNotEmpty && s != _recommendedFocusPlaceholderLegacy)
      .toList();
}

class AnalysisScreen extends StatefulWidget {
  const AnalysisScreen({
    super.key,
    required this.apiClient,
    this.result,
    this.imageBytes,
    this.uploadFilename,
    this.demoLoading = false,
    this.liteMode = false,
    this.matchPinPreview = false,
  }) : assert(demoLoading || result != null || imageBytes != null);

  final ApiClient apiClient;
  final AnalyzeResult? result;
  final Uint8List? imageBytes;
  final String? uploadFilename;
  final bool demoLoading;
  final bool liteMode;
  final bool matchPinPreview;

  @override
  State<AnalysisScreen> createState() => _AnalysisScreenState();
}

class _AnalysisScreenState extends State<AnalysisScreen> {
  String _progressMessage = '분석을 시작합니다…';
  String? _progressStep;
  SolutionAnalysis? _analysis;
  GeneratedProblemSet? _problemSet;
  AnalyzeResult? _finalResult;
  String? _error;
  bool _running = false;
  final List<({String excerpt, String question, List<String> options})>
      _pendingMarks = [];
  final Map<int, String> _markPicks = {};
  Completer<List<({String excerpt, String chosen})>>? _markGate;

  @override
  void initState() {
    super.initState();
    if (widget.demoLoading) {
      _running = true;
      _progressMessage = '풀이 사진을 읽는 중…';
      _progressStep = 'vision';
    } else if (widget.result != null) {
      _finalResult = widget.result;
      _analysis = widget.result!.submission.analysis;
      _problemSet = widget.result!.problemSet;
    } else {
      _running = true;
      WidgetsBinding.instance.addPostFrameCallback((_) => _startStreamingAnalyze());
    }
  }

  @override
  void dispose() {
    final gate = _markGate;
    if (gate != null && !gate.isCompleted) {
      gate.complete(const []);
    }
    super.dispose();
  }

  String? _resolveSubmissionImageUrl() {
    final path = _finalResult?.submission.imageUrl;
    if (path == null || path.trim().isEmpty) return null;
    if (path.startsWith('http://') || path.startsWith('https://')) {
      return path;
    }
    final base = widget.apiClient.baseUrl.replaceAll(RegExp(r'/$'), '');
    return path.startsWith('/') ? '$base$path' : '$base/$path';
  }

  int _progressRank(String? step) {
    switch (step) {
      case 'upload':
        return 1;
      case 'vision':
      case 'similar':
        return 2;
      case 'tutor':
        return 3;
      case 'save':
        return 4;
      default:
        return 0;
    }
  }

  bool _hasTutorData() =>
      _analysis?.hasTutorData ?? false;

  bool _similarStillPending() =>
      _problemSet == null || _problemSet!.problems.isEmpty;

  bool _shouldAdvanceProgress(String? nextStep) {
    if (nextStep == null) return false;
    if (nextStep == 'similar' && _progressStep == 'tutor') {
      return _hasTutorData();
    }
    final nextRank = _progressRank(nextStep);
    final curRank = _progressRank(_progressStep);
    return nextRank >= curRank;
  }

  void _maybeShowSimilarAfterTutor() {
    if (_hasTutorData() && _similarStillPending()) {
      _progressStep = 'similar';
      _progressMessage = '유사 문제 만드는 중…';
    }
  }

  void _applyStreamEvent(Map<String, dynamic> event) {
    final type = event['type'] as String?;
    final step = event['step'] as String?;
    final message = event['message'] as String?;

    if (type == 'partial') {
      if (step == 'vision' || step == 'tutor') {
        final raw = event['analysis'];
        if (raw is Map) {
          _analysis = SolutionAnalysis.fromJson(raw.cast<String, dynamic>());
        }
        if (step == 'tutor') {
          _maybeShowSimilarAfterTutor();
        }
      } else if (step == 'similar') {
        final raw = event['problemSet'];
        if (raw is Map) {
          _problemSet = GeneratedProblemSet.fromJson(raw.cast<String, dynamic>());
        }
      }
    }

    if (message != null &&
        message.isNotEmpty &&
        step != null &&
        (type == 'progress' || type == 'partial') &&
        _shouldAdvanceProgress(step)) {
      _progressStep = step;
      _progressMessage = message;
    }
  }

  Future<void> _startStreamingAnalyze() async {
    final bytes = widget.imageBytes;
    if (bytes == null) return;

    try {
      final result = await widget.apiClient.analyzeImageBytes(
        bytes,
        filename: widget.uploadFilename ?? 'upload.jpg',
        qualityMode: AnalyzeQualityMode.balanced,
        onStreamEvent: (event) {
          if (!mounted) return;
          setState(() => _applyStreamEvent(event));
        },
        confirmUncertainMarks: _confirmUncertainMarks,
      );
      if (!mounted) return;
      final prefs = await getAppPrefs();
      await prefs.setBool(_kStudyReturnUser, true);
      setState(() {
        _running = false;
        _finalResult = result;
        _analysis = result.submission.analysis;
        _problemSet = result.problemSet;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _running = false;
        _error = e.toString();
      });
    }
  }

  Future<List<({String excerpt, String chosen})>> _confirmUncertainMarks(
    List<({String excerpt, String question, List<String> options})> marks,
  ) {
    final gate = Completer<List<({String excerpt, String chosen})>>();
    _markGate = gate;
    if (mounted) {
      setState(() {
        _pendingMarks
          ..clear()
          ..addAll(marks);
        _markPicks.clear();
      });
    }
    return gate.future;
  }

  void _finishUncertainMarks({required bool keepOriginal}) {
    final gate = _markGate;
    if (gate == null || gate.isCompleted) return;
    gate.complete([
      for (var i = 0; i < _pendingMarks.length; i++)
        (
          excerpt: _pendingMarks[i].excerpt,
          chosen: keepOriginal
              ? _pendingMarks[i].excerpt
              : (_markPicks[i] ?? _pendingMarks[i].excerpt),
        ),
    ]);
    setState(() {
      _pendingMarks.clear();
      _markPicks.clear();
    });
  }

  String _headline(String summary) {
    final text = summary.trim();
    if (text.isEmpty) return '오답 원인을 정리했어요';
    final first = text.split(RegExp(r'(?<=[.!?。])\s+')).first.trim();
    if (first.length <= 72) return first;
    return '${first.substring(0, 72)}…';
  }

  @override
  Widget build(BuildContext context) {
    if (_error != null) {
      return Scaffold(
        appBar: AppBar(title: const Text('AI 풀이 분석')),
        body: GlassAtmosphere(
          child: SafeArea(
            child: Padding(
              padding: TabletLayout.pagePadding(context),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Text(_error!, style: const TextStyle(color: AppColors.accent)),
                  const SizedBox(height: 16),
                  GlassPrimaryButton(
                    label: '돌아가기',
                    onPressed: () => Navigator.of(context).pop(),
                  ),
                ],
              ),
            ),
          ),
        ),
      );
    }

    final analysis = _analysis;
    final problemSet = _problemSet;
    final visionReady = analysis?.hasVisionData ?? false;
    final tutorReady = analysis?.hasTutorData ?? false;
    final similarReady = problemSet != null && problemSet.problems.isNotEmpty;

    final titleStyle = TextStyle(
      fontSize: TabletLayout.isWideTablet(context) ? 20 : 17,
      fontWeight: FontWeight.w900,
    );
    final bodyStyle = TextStyle(
      color: AppColors.textSub,
      height: 1.45,
      fontSize: TabletLayout.body(context),
    );

    final weakShown =
        analysis != null ? _meaningfulWeakConcepts(analysis.weakConcepts) : <String>[];
    final focusShown = analysis != null
        ? _meaningfulRecommendedFocus(analysis.recommendedFocus)
        : <String>[];
    final showTrainingSection = !widget.liteMode &&
        tutorReady &&
        (weakShown.isNotEmpty || focusShown.isNotEmpty);

    final networkImageUrl = _resolveSubmissionImageUrl();

    return Scaffold(
      appBar: widget.matchPinPreview
          ? null
          : AppBar(
              title: Text(
                tutorReady ? '' : (widget.liteMode ? '풀이 분석' : 'AI 풀이 분석'),
              ),
            ),
      body: GlassAtmosphere(
        child: SafeArea(
          child: TabletBody(
            child: ListView(
              padding: TabletLayout.pagePadding(context),
              children: [
              if (_pendingMarks.isNotEmpty) ...[
                _HandwritingCheckCard(
                  marks: _pendingMarks,
                  picks: _markPicks,
                  onPick: (index, option) {
                    setState(() => _markPicks[index] = option);
                  },
                  canContinue: _pendingMarks.asMap().entries.every(
                        (entry) => (_markPicks[entry.key] ?? '').isNotEmpty,
                      ),
                  onContinue: () => _finishUncertainMarks(keepOriginal: false),
                  onSkip: () => _finishUncertainMarks(keepOriginal: true),
                ),
                const SizedBox(height: 16),
              ],
              if (tutorReady && analysis != null) ...[
                Text(
                  '분석 완료',
                  textAlign: TextAlign.center,
                  style: TextStyle(
                    color: AppColors.primaryDark,
                    fontSize: TabletLayout.body(context),
                    fontWeight: FontWeight.w700,
                  ),
                ),
                const SizedBox(height: 10),
                Text(
                  analysis.errorSummary.trim().isNotEmpty
                      ? _headline(analysis.errorSummary)
                      : '오답 원인을 정리했어요',
                  textAlign: TextAlign.center,
                  style: TextStyle(
                    fontSize: TabletLayout.isWideTablet(context) ? 26 : 22,
                    fontWeight: FontWeight.w900,
                    height: 1.3,
                    color: AppColors.text,
                  ),
                ),
                const SizedBox(height: 18),
                AppInfoRow(
                  icon: AppIcons.chart,
                  title: '약한 유형',
                  subtitle: weakShown.isNotEmpty
                      ? weakShown.first
                      : '아직 유형을 좁히는 중',
                ),
                const SizedBox(height: 10),
                AppInfoRow(
                  icon: AppIcons.target,
                  title: '추천 훈련',
                  subtitle: focusShown.isNotEmpty
                      ? focusShown.first
                      : '같은 유형 5문제',
                ),
                const SizedBox(height: 18),
                if (similarReady)
                  GlassPrimaryButton(
                    label: '비슷한 문제 풀기',
                    onPressed: () {
                      final set = _problemSet;
                      if (set == null) return;
                      Navigator.of(context).push(
                        MaterialPageRoute(
                          builder: (_) => PracticeScreen(
                            apiClient: widget.apiClient,
                            problemSet: set,
                            liteMode: widget.liteMode,
                          ),
                        ),
                      );
                    },
                  )
                else
                  const GlassPrimaryButton(label: '비슷한 문제 풀기', onPressed: null),
                const SizedBox(height: 10),
                OutlinedButton(
                  // 카메라 → 업로드 → 분석으로 쌓였으니, 한 장만 닫으면 업로드 화면이다.
                  onPressed: () =>
                      Navigator.of(context).popUntil((r) => r.isFirst),
                  child: const Text('홈으로'),
                ),
                if (widget.matchPinPreview) const SizedBox(height: 24),
                if (!widget.matchPinPreview) const SizedBox(height: 22),
              ],
              if (!widget.matchPinPreview) ...[
              AppCard(
                padding: const EdgeInsets.all(14),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      '제출한 풀이 사진',
                      style: TextStyle(
                        color: AppColors.textSub,
                        fontSize: TabletLayout.body(context) - 1,
                      ),
                    ),
                    const SizedBox(height: 10),
                    if (widget.imageBytes != null)
                      _SubmittedSolutionImage(
                        child: Image.memory(
                          widget.imageBytes!,
                          fit: BoxFit.contain,
                          width: double.infinity,
                        ),
                      )
                    else if (networkImageUrl != null)
                      _SubmittedSolutionImage(
                        child: Image.network(
                          networkImageUrl,
                          fit: BoxFit.contain,
                          width: double.infinity,
                          loadingBuilder: (context, child, progress) {
                            if (progress == null) return child;
                            return const AspectRatio(
                              aspectRatio: 4 / 3,
                              child: Center(
                                child: CircularProgressIndicator(strokeWidth: 2),
                              ),
                            );
                          },
                          errorBuilder: (_, __, ___) => const AspectRatio(
                            aspectRatio: 4 / 3,
                            child: Center(
                              child: Text(
                                '이미지를 불러올 수 없습니다.',
                                style: TextStyle(color: AppColors.textSub),
                              ),
                            ),
                          ),
                        ),
                      )
                    else
                      const Padding(
                        padding: EdgeInsets.symmetric(vertical: 8),
                        child: SkeletonLines(
                          widthFactors: [0.88, 0.72, 0.56],
                        ),
                      ),
                  ],
                ),
              ),
              const SizedBox(height: 14),
              // 유사 문제 생성 단계('similar')는 AI 풀이가 끝난 뒤이므로
              // 상단이 아니라 화면 맨 아래에 표시한다.
              if (_running && _progressStep != 'similar')
                Padding(
                  padding: const EdgeInsets.only(bottom: 12),
                  child: Text(
                    _progressMessage,
                    style: const TextStyle(
                      color: AppColors.primary,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
              Wrap(
                spacing: 8,
                runSpacing: 8,
                children: [
                  if (tutorReady && analysis != null)
                    TagChip('신뢰도 ${(analysis.confidence * 100).round()}%')
                  else
                    SkeletonBox(width: 88, height: 14, borderRadius: 999),
                  if (visionReady && analysis!.imageQualityWarning)
                    const TagChip(
                      '이미지가 흐린 것 같아요',
                      color: AppColors.warning,
                    ),
                ],
              ),
              const SizedBox(height: 16),
              AppCard(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text('추출한 문제', style: titleStyle),
                    const SizedBox(height: 10),
                    if (visionReady && analysis != null)
                      MixedMathText(
                        analysis.problemText,
                        style: bodyStyle,
                        readableSolutionStep: true,
                      )
                    else
                      const SkeletonLines(
                        widthFactors: SkeletonLines.paragraph,
                      ),
                    const Divider(height: 30),
                    Row(
                      children: [
                        Expanded(
                          child: _AnswerBox(
                            title: '학생 답안',
                            value: visionReady && analysis != null
                                ? analysis.extractedStudentAnswer
                                : null,
                            wide: TabletLayout.isWideTablet(context),
                            valueBold: true,
                          ),
                        ),
                        const SizedBox(width: 10),
                        Expanded(
                          child: _AnswerBox(
                            title: '추정 정답',
                            value: tutorReady && analysis != null
                                ? analysis.inferredCorrectAnswer
                                : null,
                            wide: TabletLayout.isWideTablet(context),
                            valueBold: true,
                          ),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
              const SizedBox(height: 14),
              AppCard(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text('정답 풀이', style: titleStyle),
                    const SizedBox(height: 12),
                    if (tutorReady &&
                        analysis != null &&
                        analysis.referenceSolutionSteps.isNotEmpty)
                      for (final step in analysis.referenceSolutionSteps)
                        Padding(
                          padding: const EdgeInsets.only(bottom: 10),
                          child: Row(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Text('• ', style: bodyStyle.copyWith(color: AppColors.success)),
                              Expanded(
                                child: MixedMathText(
                                  step,
                                  style: bodyStyle,
                                  readableSolutionStep: true,
                                ),
                              ),
                            ],
                          ),
                        )
                    else
                      const SkeletonLines(
                        widthFactors: SkeletonLines.answerSolution,
                      ),
                  ],
                ),
              ),
              const SizedBox(height: 14),
              AppCard(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text('풀이과정', style: titleStyle),
                    const SizedBox(height: 12),
                    if (visionReady && analysis != null && analysis.solutionSteps.isNotEmpty)
                      for (final step in analysis.solutionSteps)
                        Padding(
                          padding: const EdgeInsets.only(bottom: 10),
                          child: Row(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Text('• ', style: bodyStyle),
                              Expanded(
                                child: MixedMathText(
                                  step,
                                  style: bodyStyle,
                                  readableSolutionStep: true,
                                ),
                              ),
                            ],
                          ),
                        )
                    else if (visionReady)
                      Text(
                        '읽을 수 있는 손글씨 단계가 없습니다.',
                        style: bodyStyle.copyWith(color: AppColors.textSub),
                      )
                    else
                      const SkeletonLines(
                        widthFactors: SkeletonLines.studentSteps,
                      ),
                    if (visionReady) ...[
                      const SizedBox(height: 16),
                      const Divider(height: 1),
                      const SizedBox(height: 12),
                      Text(
                        tutorReady ? '오답 진단' : '오답 진단 중…',
                        style: TextStyle(
                          color: AppColors.textSub,
                          fontSize: TabletLayout.body(context) - 1,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                      const SizedBox(height: 10),
                      if (tutorReady && analysis != null)
                        Container(
                          width: double.infinity,
                          padding: const EdgeInsets.symmetric(
                            horizontal: 12,
                            vertical: 10,
                          ),
                          decoration: BoxDecoration(
                            color: AppColors.accent.withValues(alpha: 0.1),
                            borderRadius: BorderRadius.circular(AppRadii.md),
                            border: Border.all(
                              color: AppColors.accent.withValues(alpha: 0.28),
                            ),
                          ),
                          child: MixedMathText(
                            analysis.errorSummary,
                            style: TextStyle(
                              color: AppColors.text,
                              height: 1.55,
                              fontSize: TabletLayout.body(context),
                            ),
                            readableSolutionStep: true,
                          ),
                        )
                      else
                        const SkeletonLines(
                          widthFactors: SkeletonLines.error,
                          tint: SkeletonTint.error,
                        ),
                    ],
                  ],
                ),
              ),
              if (showTrainingSection && analysis != null) ...[
                const SizedBox(height: 14),
                AppCard(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      if (weakShown.isNotEmpty) ...[
                        Text('부족 개념', style: titleStyle),
                        const SizedBox(height: 12),
                        Wrap(
                          spacing: 8,
                          runSpacing: 8,
                          children: [
                            for (final concept in weakShown) TagChip(concept),
                          ],
                        ),
                      ],
                      if (weakShown.isNotEmpty && focusShown.isNotEmpty)
                        const SizedBox(height: 16),
                      if (focusShown.isNotEmpty) ...[
                        Text('추천 훈련', style: titleStyle),
                        const SizedBox(height: 10),
                        for (final focus in focusShown)
                          Padding(
                            padding: const EdgeInsets.only(bottom: 8),
                            child: Row(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text('• ', style: bodyStyle),
                                Expanded(
                                  child: MixedMathText(focus, style: bodyStyle),
                                ),
                              ],
                            ),
                          ),
                      ],
                    ],
                  ),
                ),
              ] else if (!tutorReady) ...[
                const SizedBox(height: 14),
                AppCard(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      Text('부족 개념·추천 훈련', style: titleStyle),
                      const SizedBox(height: 12),
                      const SkeletonLines(
                        widthFactors: SkeletonLines.training,
                      ),
                    ],
                  ),
                ),
              ],
              const SizedBox(height: 18),
              if (similarReady) ...[
                OutlinedButton.icon(
                  icon: const Icon(AppIcons.pdf, size: 18),
                  label: const Text('유사문제 PDF로 받기'),
                  onPressed: () async {
                    final set = _problemSet;
                    if (set == null) return;
                    try {
                      await openSimilarProblemsPdf(
                        context,
                        set,
                      );
                    } catch (e) {
                      if (!context.mounted) return;
                      ScaffoldMessenger.of(context).showSnackBar(
                        SnackBar(content: Text('PDF를 만들지 못했습니다: $e')),
                      );
                    }
                  },
                ),
                if (!tutorReady) ...[
                  const SizedBox(height: 12),
                  GlassPrimaryButton(
                    label: '비슷한 문제 풀기',
                    onPressed: () {
                      final set = _problemSet;
                      if (set == null) return;
                      Navigator.of(context).push(
                        MaterialPageRoute(
                          builder: (_) => PracticeScreen(
                            apiClient: widget.apiClient,
                            problemSet: set,
                            liteMode: widget.liteMode,
                          ),
                        ),
                      );
                    },
                  ),
                ],
                if (_running) ...[
                  const SizedBox(height: 12),
                  Text(
                    '분석을 마무리하는 중에도 유사 문제는 바로 풀 수 있어요.',
                    textAlign: TextAlign.center,
                    style: TextStyle(
                      color: AppColors.textSub,
                      fontSize: TabletLayout.body(context) - 1,
                    ),
                  ),
                ],
              ] else if (_running && _progressStep == 'similar') ...[
                Center(
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      const SizedBox(
                        width: 16,
                        height: 16,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      ),
                      const SizedBox(width: 10),
                      Text(
                        _progressMessage,
                        style: const TextStyle(
                          color: AppColors.primary,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 8),
              ] else ...[
                const SkeletonLines(widthFactors: SkeletonLines.button),
                const SizedBox(height: 12),
                const SkeletonLines(widthFactors: [0.72]),
              ],
              ],
            ],
          ),
        ),
      ),
      ),
    );
  }
}

class _AnswerBox extends StatelessWidget {
  const _AnswerBox({
    required this.title,
    required this.value,
    required this.wide,
    this.valueBold = false,
  });

  final String title;
  final String? value;
  final bool wide;
  final bool valueBold;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: EdgeInsets.all(wide ? 16 : 12),
      decoration: BoxDecoration(
        color: AppColors.surfaceElevated,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: AppColors.border),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            title,
            style: TextStyle(
              color: AppColors.textSub,
              fontSize: wide ? 14 : 12,
            ),
          ),
          const SizedBox(height: 8),
          if (value != null && value!.trim().isNotEmpty)
          MixedMathText(
            value!,
            style: TextStyle(
              color: AppColors.text,
              fontWeight: valueBold ? FontWeight.w800 : FontWeight.w600,
              fontSize: wide ? 18 : 16,
            ),
            readableSolutionStep: true,
            paragraphSoftBreak: title == '추정 정답',
          )
          else
            SkeletonLines(
              widthFactors: title == '추정 정답'
                  ? const [0.68, 0.52]
                  : SkeletonLines.short,
              lineHeight: wide ? 14 : 12,
              gap: 6,
            ),
        ],
      ),
    );
  }
}

class _SubmittedSolutionImage extends StatelessWidget {
  const _SubmittedSolutionImage({required this.child});

  final Widget child;

  @override
  Widget build(BuildContext context) {
    return Container(
      width: double.infinity,
      constraints: const BoxConstraints(maxHeight: 240),
      decoration: BoxDecoration(
        color: AppColors.surfaceMuted,
        borderRadius: BorderRadius.circular(AppRadii.md),
      ),
      clipBehavior: Clip.antiAlias,
      child: child,
    );
  }
}

class _HandwritingCheckCard extends StatelessWidget {
  const _HandwritingCheckCard({
    required this.marks,
    required this.picks,
    required this.onPick,
    required this.canContinue,
    required this.onContinue,
    required this.onSkip,
  });

  final List<({String excerpt, String question, List<String> options})> marks;
  final Map<int, String> picks;
  final void Function(int index, String option) onPick;
  final bool canContinue;
  final VoidCallback onContinue;
  final VoidCallback onSkip;

  @override
  Widget build(BuildContext context) {
    return AppCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          const Text(
            '이 글씨가 맞나요?',
            style: TextStyle(
              fontSize: 18,
              fontWeight: FontWeight.w800,
              color: AppColors.text,
            ),
          ),
          const SizedBox(height: 6),
          const Text(
            '애매한 숫자나 기호만 확인하면, 그다음 오답 원인을 말해요.',
            style: TextStyle(color: AppColors.textSub, height: 1.4),
          ),
          const SizedBox(height: 14),
          for (var i = 0; i < marks.length; i++) ...[
            Text(
              marks[i].question,
              style: const TextStyle(fontWeight: FontWeight.w700),
            ),
            const SizedBox(height: 8),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: [
                for (final option in marks[i].options)
                  ChoiceChip(
                    label: Text(option),
                    selected: picks[i] == option,
                    onSelected: (_) => onPick(i, option),
                  ),
              ],
            ),
            const SizedBox(height: 14),
          ],
          FilledButton(
            onPressed: canContinue ? onContinue : null,
            child: const Text('이 글자로 분석하기'),
          ),
          const SizedBox(height: 8),
          TextButton(
            onPressed: onSkip,
            child: const Text('그대로 분석하기'),
          ),
        ],
      ),
    );
  }
}
